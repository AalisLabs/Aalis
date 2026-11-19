import { afterEach, describe, expect, it } from 'vitest';
import {
  App,
  config,
  definePlugin,
  defineService,
  type Logger,
  lifecycle,
  provide,
} from '../../packages/core/src/index.js';
import { deferred } from '../helpers/deferred.js';

// stop() 单飞：重入汇入同一 Promise，收尾回调里再调不另起一次停机。
// 已静置时先冻 shuttingDown 再 await idle，避免微任务窗口里 bounce 抢跑留下 pending 幽灵。
// 停机中 unload 在 disposed-join 之前立即拒绝，不与已有计划互等。

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function capturingLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const logger: Logger = {
    debug: (...a: unknown[]) => void lines.push(`debug:${a.map(String).join(' ')}`),
    info: (...a: unknown[]) => void lines.push(`info:${a.map(String).join(' ')}`),
    warn: (...a: unknown[]) => void lines.push(a.map(String).join(' ')),
    error: (...a: unknown[]) => void lines.push(`error:${a.map(String).join(' ')}`),
    child: () => logger,
  };
  return { logger, lines };
}

function capturingApp(opts?: { disposeTimeoutMs?: number }): { app: App; lines: string[] } {
  const { logger, lines } = capturingLogger();
  return {
    app: new App({
      logLevel: 'error',
      logger,
      disposeTimeoutMs: opts?.disposeTimeoutMs,
    }),
    lines,
  };
}

async function stopWithin(app: App, ms = 4000): Promise<'ok' | 'hung'> {
  return Promise.race([app.stop().then(() => 'ok' as const), sleep(ms).then(() => 'hung' as const)]);
}

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

interface Box {
  save(data: string): void;
}

describe('App.stop() 单飞与停机窗口', () => {
  it('并发两次 stop()：都落定、drain/close 只跑一遍', async () => {
    const { app, lines } = capturingApp();
    apps.push(app);
    let drains = 0;
    let closes = 0;
    await app.plugin(
      definePlugin({
        name: 'p',
        uses: { lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDrain(async () => {
            drains++;
            await sleep(40);
          });
          lifecycle.use.onDispose(() => {
            closes++;
          });
        },
      }),
    );
    await app.plugins.idle();
    expect(app.plugins.getPlugin('p')?.state).toBe('active');
    const [a, b] = await Promise.all([stopWithin(app, 4000), stopWithin(app, 4000)]);
    expect({ a, b, drains, closes }, lines.join(' | ')).toEqual({ a: 'ok', b: 'ok', drains: 1, closes: 1 });
  });

  it('收尾回调里再次请求 stop()：共享完成对象，不重复启动停机', async () => {
    const { app, lines } = capturingApp();
    apps.push(app);
    const log: string[] = [];
    let nested: Promise<void> | undefined;
    await app.plugin(
      definePlugin({
        name: 'p',
        uses: { lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDrain(() => {
            log.push('drain');
            // 不能 await 或返回这个 Promise：停机本身还要等当前回调返回
            nested = app.stop();
          });
          lifecycle.use.onDispose(() => void log.push('dispose'));
        },
      }),
    );
    await app.plugins.idle();
    expect(app.plugins.getPlugin('p')?.state).toBe('active');
    const stopping = app.stop();
    const outcome = await stopWithin(app, 3000);
    expect({ outcome, disposed: app.plugins.getPlugin('p')?.state }, lines.join(' | ')).toEqual({
      outcome: 'ok',
      disposed: 'disposed',
    });
    expect(log).toEqual(['drain', 'dispose']);
    expect(nested).toBe(stopping);
  });

  it('收尾期间的外部 stop() 不提前完成，继续等收尾与异步清理真正落定', async () => {
    const { app } = capturingApp();
    apps.push(app);
    const drainEntered = deferred();
    const drainGate = deferred();
    const cleanupEntered = deferred();
    const cleanupGate = deferred();
    const saved: string[] = [];
    await app.plugin(
      definePlugin({
        name: 'writer',
        uses: { lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDrain(async () => {
            drainEntered.resolve();
            await drainGate.promise;
          });
          lifecycle.use.onDispose(async () => {
            cleanupEntered.resolve();
            await cleanupGate.promise;
            saved.push('last-message');
          });
        },
      }),
    );
    const first = app.stop();
    let secondDone = false;
    try {
      await drainEntered.promise;
      const second = app.stop();
      second.then(() => {
        secondDone = true;
      });
      await Promise.resolve();
      expect(secondDone).toBe(false);
      expect(second).toBe(first);
      expect(saved).toEqual([]);

      drainGate.resolve();
      await cleanupEntered.promise;
      expect(secondDone).toBe(false);
      expect(saved).toEqual([]);
      expect(app.stop()).toBe(first);

      cleanupGate.resolve();
      await second;
      expect(secondDone).toBe(true);
      expect(saved).toEqual(['last-message']);
      expect(app.plugins.getPlugin('writer')?.state).toBe('disposed');
    } finally {
      drainGate.resolve();
      cleanupGate.resolve();
      await first;
    }
  });

  it('同步日志回调中的 stop() 也汇入同一关闭，不重复启动停机', async () => {
    const { logger } = capturingLogger();
    let app: App;
    let nested: Promise<void> | undefined;
    let calls = 0;
    logger.info = message => {
      if (message !== '正在停止...') return;
      calls++;
      // 错误实现重新进入 runStop 时只记录，不再次递归，以免击穿 worker 栈。
      if (calls === 1) nested = app.stop();
    };
    app = new App({ logLevel: 'error', logger });
    apps.push(app);
    const stopping = app.stop();
    await stopping;
    expect(nested).toBe(stopping);
    expect(calls).toBe(1);
  });

  it('「正在停止...」的日志回调里发起的六个管理动作都被拒，条目照常随停机关闭', async () => {
    const { logger } = capturingLogger();
    let app: App;
    const applied: string[] = [];
    const plain = (name: string) => definePlugin({ name, apply: () => void applied.push(name) });
    const asked: Record<string, Promise<boolean>> = {};
    logger.info = message => {
      if (message !== '正在停止...') return;
      asked.bounce = app.plugins.bounce('b');
      asked.updateConfig = app.plugins.updateConfig('c', { n: 1 });
      asked.enable = app.plugins.enable('off');
      asked.disable = app.plugins.disable('d');
      asked.unload = app.plugins.unload('u');
      asked.register = app.plugins.register(plain('late'));
    };
    app = new App({ logLevel: 'error', logger });
    apps.push(app);
    const configurable = definePlugin({
      name: 'c',
      configSchema: { n: { type: 'number', label: 'n', default: 0 } },
      uses: { config },
      apply: () => void applied.push('c'),
    });
    await app.pluginAll([
      { definition: plain('b') },
      { definition: configurable, config: { n: 0 } },
      { definition: plain('off'), disabled: true },
      { definition: plain('d') },
      { definition: plain('u') },
    ]);
    await app.plugins.idle();

    await app.stop();
    const answered: Record<string, boolean> = {};
    for (const [action, result] of Object.entries(asked)) answered[action] = await result;
    expect(answered).toEqual({
      bounce: false,
      updateConfig: false,
      enable: false,
      disable: false,
      unload: false,
      register: false,
    });
    const state = (id: string) => app.plugins.getPlugin(id)?.state;
    expect({
      b: state('b'),
      c: state('c'),
      off: state('off'),
      d: state('d'),
      u: state('u'),
      late: state('late'),
    }).toEqual({
      b: 'disposed',
      c: 'disposed',
      off: 'disabled',
      d: 'disposed',
      u: 'disposed',
      late: undefined,
    });
    expect(app.plugins.getPlugin('c')?.config).toEqual({ n: 0 });
    expect(applied).toEqual(['b', 'c', 'd', 'u']);
  });

  it('stop 完成后再次 stop()：立即落定', async () => {
    const { app } = capturingApp();
    apps.push(app);
    await app.plugin(definePlugin({ name: 'p', apply() {} }));
    await app.plugins.idle();
    expect(await stopWithin(app)).toBe('ok');
    expect(await stopWithin(app, 500)).toBe('ok');
  });

  it('已静置时 Promise.resolve().then(bounce) 与 stop() 并行：bounce=false 且停机后 disposed', async () => {
    const app = new App({ logLevel: 'error' });
    apps.push(app);
    await app.plugin(
      definePlugin({
        name: 'store',
        configSchema: { n: { type: 'number', label: 'n', default: 0 } },
        uses: { config, lifecycle },
        apply({ lifecycle: lc }) {
          lc.use.onDispose(() => {});
        },
      }),
    );
    await app.plugins.idle();
    expect(app.plugins.getPlugin('store')?.state).toBe('active');

    const bounceP = Promise.resolve().then(() => app.plugins.updateConfig('store', { n: 1 }));
    const stopP = app.stop();
    const bounced = await bounceP;
    await stopP;
    const state = app.plugins.getPlugin('store')?.state;
    expect({ bounced, state }, '先冻 shuttingDown 再 await idle，微任务窗口内 bounce 必须被拒').toEqual({
      bounced: false,
      state: 'disposed',
    });
  });

  it('onDrain 窗口内 unload 提供者：立即 false 且消费者仍交接，不得 join 互等', async () => {
    const { app } = capturingApp({ disposeTimeoutMs: 800 });
    apps.push(app);
    const store = defineService<Box>('sf-drain-unl');
    const saved: string[] = [];
    const gate = deferred();
    await app.plugin(
      definePlugin({
        name: 'store',
        uses: { provide, lifecycle },
        provides: [store],
        apply({ provide, lifecycle }) {
          let closed = false;
          provide.use(store, {
            save(data) {
              if (closed) throw new Error('store 已关闭');
              saved.push(data);
            },
          });
          lifecycle.use.onDispose(() => {
            closed = true;
          });
        },
      }),
    );
    await app.plugin(
      definePlugin({
        name: 'writer',
        uses: { store, lifecycle },
        apply({ store, lifecycle }) {
          lifecycle.use.onDrain(async () => {
            gate.resolve();
            await sleep(80);
            store.use.save('writer:last');
          });
        },
      }),
    );
    await app.plugins.idle();
    expect(app.plugins.getPlugin('store')?.state).toBe('active');
    const stopping = app.stop();
    await gate.promise;
    const t0 = Date.now();
    const unloaded = await app.plugins.unload('store');
    const unloadMs = Date.now() - t0;
    const outcome = await Promise.race([stopping.then(() => 'ok' as const), sleep(4000).then(() => 'hung' as const)]);
    expect({ outcome, unloaded, saved }, 'unload 应立即 false 且不得把 writer 交接拖过 disposeTimeout').toEqual(
      expect.objectContaining({ outcome: 'ok', unloaded: false, saved: ['writer:last'] }),
    );
    expect(unloadMs, `unload join 了在飞计划 unloadMs=${unloadMs}`).toBeLessThan(400);
  });
});
