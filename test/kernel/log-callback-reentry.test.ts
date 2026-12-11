import { afterEach, describe, expect, it } from 'vitest';
import { definePlugin, defineService, Kernel, lifecycle, provide, services } from '../../packages/kernel/src/index.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { accepted } from '../helpers/accepted.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { reportTo } from '../helpers/report-to.js';

// 宿主日志器的回调是外部代码。插件管理器在状态改到一半时记日志，回调若当场执行，里面发起的管理动作或 stop() 看到的是
// 半截状态，写下的状态随后又被这次改动剩下的步骤覆盖。管理器的日志推迟一个微任务再交给宿主，回调看到的是改完之后的状态。

type Box = { save(v?: string): void };
const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

/** 日志器：某一级的消息含 needle 时触发一次 action */
function hooked(level: 'debug' | 'info' | 'warn' | 'error', needle: string, action: () => void): Logger {
  let fired = false;
  const logger: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => logger };
  logger[level] = (message: string, ...args: unknown[]) => {
    if (fired || ![message, ...args].map(String).join(' ').includes(needle)) return;
    fired = true;
    action();
  };
  return logger;
}

function makeApp(logger: Logger): Kernel {
  const app = new Kernel({ report: reportTo(logger) });
  apps.push(app);
  return app;
}

const stopWithin = (app: Kernel, ms: number): Promise<'ok' | 'timeout'> =>
  Promise.race([
    app.stop().then(() => 'ok' as const),
    new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), ms)),
  ]);

const state = (app: Kernel, id: string) => app.plugins.getPlugin(id)?.state;

describe('日志回调里停用插件：不被这次改动写回', () => {
  it('依赖丢失记「插件回到等待」时停用它：之后仍停用，依赖恢复也不再激活（规则 6、8、15、17）', async () => {
    let app!: Kernel;
    let disabling: Promise<boolean> | undefined;
    app = makeApp(
      hooked('info', '插件回到等待: c-a', () => {
        disabling = accepted(app.plugins.disable('c-a'));
      }),
    );
    const dep = defineService<{ v: number }>('zz-log-dep');
    const host = app.bind({ provide });
    const off = host.provide.use(dep, { v: 1 });
    for (const name of ['c-a', 'c-b']) await app.plugins.register(definePlugin({ name, uses: { dep }, apply() {} }));
    off();
    await pluginsSettled(app);
    expect(await disabling).toBe(true);
    expect(state(app, 'c-a')).toBe('disabled');
    host.provide.use(dep, { v: 2 });
    await pluginsSettled(app);
    expect([state(app, 'c-a'), state(app, 'c-b')]).toEqual(['disabled', 'active']);
  });

  it('激活失败记日志时停用它：终态是 disabled，不被写回 error（规则 15、17）', async () => {
    let app!: Kernel;
    let disabling: Promise<boolean> | undefined;
    app = makeApp(
      hooked('error', '激活失败', () => {
        disabling = accepted(app.plugins.disable('boom'));
      }),
    );
    await app.plugins.register(
      definePlugin({
        name: 'boom',
        apply() {
          throw new Error('zz-boom');
        },
      }),
    );
    expect(await disabling).toBe(true);
    await pluginsSettled(app);
    expect(state(app, 'boom')).toBe('disabled');
  });

  it('初始化期间 required 服务不可用、记日志时停用它：终态是 disabled，不被写回 pending（规则 6、15、17）', async () => {
    let app!: Kernel;
    let disabling: Promise<boolean> | undefined;
    app = makeApp(
      hooked('debug', 'required 服务不可用', () => {
        disabling = accepted(app.plugins.disable('zz-retry'));
      }),
    );
    const svc = defineService<Box>('zz-log-retry');
    const host = app.bind({ provide });
    const off = host.provide.use(svc, { save() {} });
    await app.plugins.register(
      definePlugin({
        name: 'zz-retry',
        uses: { s: svc },
        apply({ s }) {
          off();
          s.use.save('x');
        },
      }),
    );
    expect(await disabling).toBe(true);
    host.provide.use(svc, { save() {} });
    await pluginsSettled(app);
    expect(state(app, 'zz-retry')).toBe('disabled');
  });

  it('记「插件已激活」时停用它：终态是 disabled，服务不再上线（规则 3、15、17）', async () => {
    let app!: Kernel;
    let disabling: Promise<boolean> | undefined;
    app = makeApp(
      hooked('info', '插件已激活: zz-loose', () => {
        disabling = accepted(app.plugins.disable('zz-loose'));
      }),
    );
    const svc = defineService<Box>('zz-log-activated');
    await app.plugins.register(
      definePlugin({
        name: 'zz-loose',
        uses: { provide },
        apply({ provide }) {
          provide.use(svc, { save() {} });
        },
      }),
    );
    expect(await disabling).toBe(true);
    await pluginsSettled(app);
    expect(state(app, 'zz-loose')).toBe('disabled');
    expect(app.bind({ services }).services.use.get(svc)).toBeUndefined();
  });
});

describe('日志回调里调 stop()：停机照常结束（规则 7、16）', () => {
  it('激活失败记日志时', async () => {
    let app!: Kernel;
    let stopping: Promise<void> | undefined;
    let disposed = 0;
    app = makeApp(hooked('error', '激活失败', () => (stopping = app.stop())));
    await app.plugins.register(
      definePlugin({
        name: 'zz-fail',
        uses: { lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDispose(() => void disposed++);
          throw new Error('zz-boom');
        },
      }),
    );
    expect(stopping).toBeDefined();
    expect(await stopWithin(app, 2000)).toBe('ok');
    expect(disposed).toBe(1);
  });
});

describe('评估途中记的日志，回调里登记插件（规则 6、8、15）', () => {
  it('依赖丢失记「插件回到等待」时登记新插件：新插件照常激活', async () => {
    let app!: Kernel;
    let late: Promise<boolean> | undefined;
    app = makeApp(
      hooked('info', '插件回到等待: zz-needs', () => {
        late = accepted(app.plugins.register(definePlugin({ name: 'zz-late', apply() {} })));
      }),
    );
    const dep = defineService<Box>('zz-log-eval-dep');
    const off = app.bind({ provide }).provide.use(dep, { save() {} });
    await app.plugins.register(definePlugin({ name: 'zz-needs', uses: { dep }, apply() {} }));
    off();
    await pluginsSettled(app);
    expect(await late).toBe(true);
    expect(state(app, 'zz-late')).toBe('active');
    expect(state(app, 'zz-needs')).toBe('pending');
  });
});
