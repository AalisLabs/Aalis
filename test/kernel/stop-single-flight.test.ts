import { afterEach, describe, expect, it } from 'vitest';
import { definePlugin, defineService, Kernel, lifecycle, provide } from '../../packages/kernel/src/index.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { reportTo } from '../helpers/report-to.js';
import { silentLogger } from '../helpers/silent-logger.js';

// stop() 只停一次：重入汇入同一 Promise，清理回调里再调不另起一次停机。
// stop() 在同步段里进入停机态，避免 reload 在那个微任务的空隙里抢在停机之前执行、留下一条停在 pending 的条目。
// 停机中 unload 先判停机、立即拒绝，不去等正在关的那一次，不与停机互等。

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

function capturingApp(): { app: Kernel; lines: string[] } {
  const { logger, lines } = capturingLogger();
  return {
    app: new Kernel({ report: reportTo(logger) }),
    lines,
  };
}

async function stopWithin(app: Kernel, ms = 4000): Promise<'ok' | 'hung'> {
  return Promise.race([app.stop().then(() => 'ok' as const), sleep(ms).then(() => 'hung' as const)]);
}

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

interface Box {
  save(data: string): void;
}

describe('Kernel.stop() 只停一次，与刚开始停机的那段时间', () => {
  it('并发两次 stop()：都落定、每个清理只跑一遍（规则 16）', async () => {
    const { app, lines } = capturingApp();
    apps.push(app);
    const flushing = deferred();
    const flushGate = deferred();
    let flushes = 0;
    let closes = 0;
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDispose(() => {
            closes++;
          });
          // 后登记的先跑：卡在这里时两次 stop() 都已发出
          lifecycle.use.onDispose(async () => {
            flushes++;
            flushing.resolve();
            await flushGate.promise;
          });
        },
      }),
    );
    expect(app.plugins.getPlugin('p')?.state).toBe('active');
    const both = Promise.all([stopWithin(app, 4000), stopWithin(app, 4000)]);
    await flushing.promise;
    flushGate.resolve();
    const [a, b] = await both;
    expect({ a, b, flushes, closes }, lines.join(' | ')).toEqual({ a: 'ok', b: 'ok', flushes: 1, closes: 1 });
  });

  it('清理回调里再次请求 stop()：共享完成对象，不重复启动停机（规则 12、16）', async () => {
    const { app, lines } = capturingApp();
    apps.push(app);
    const log: string[] = [];
    let nested: Promise<void> | undefined;
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDispose(() => void log.push('dispose'));
          // 后登记的先跑
          lifecycle.use.onDispose(() => {
            log.push('flush');
            // 不能 await 或返回这个 Promise：停机本身还要等当前回调返回
            nested = app.stop();
          });
        },
      }),
    );
    expect(app.plugins.getPlugin('p')?.state).toBe('active');
    const stopping = app.stop();
    const outcome = await stopWithin(app, 3000);
    expect({ outcome, disposed: app.plugins.getPlugin('p')?.state }, lines.join(' | ')).toEqual({
      outcome: 'ok',
      disposed: 'disposed',
    });
    expect(log).toEqual(['flush', 'dispose']);
    expect(nested).toBe(stopping);
  });

  it('清理期间的外部 stop() 不提前完成，继续等清理链逐个真正落定（规则 3、12、16）', async () => {
    const { app } = capturingApp();
    apps.push(app);
    const flushEntered = deferred();
    const flushGate = deferred();
    const cleanupEntered = deferred();
    const cleanupGate = deferred();
    const saved: string[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'writer',
        uses: { lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDispose(async () => {
            cleanupEntered.resolve();
            await cleanupGate.promise;
            saved.push('last-message');
          });
          // 后登记的先跑
          lifecycle.use.onDispose(async () => {
            flushEntered.resolve();
            await flushGate.promise;
          });
        },
      }),
    );
    const first = app.stop();
    let secondDone = false;
    try {
      await flushEntered.promise;
      const second = app.stop();
      second.then(() => {
        secondDone = true;
      });
      await Promise.resolve();
      expect(secondDone).toBe(false);
      expect(second).toBe(first);
      expect(saved).toEqual([]);

      flushGate.resolve();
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
      flushGate.resolve();
      cleanupGate.resolve();
      await first;
    }
  });

  it('同步日志回调中的 stop() 也汇入同一关闭，不重复启动停机（规则 16）', async () => {
    const { logger } = capturingLogger();
    let app: Kernel;
    let nested: Promise<void> | undefined;
    let calls = 0;
    logger.info = message => {
      if (message !== '正在停止...') return;
      calls++;
      // 错误实现再次发起停机时只记录，不再次递归，以免 worker 的调用栈溢出。
      if (calls === 1) nested = app.stop();
    };
    app = new Kernel({ report: reportTo(logger) });
    apps.push(app);
    const stopping = app.stop();
    await stopping;
    expect(nested).toBe(stopping);
    expect(calls).toBe(1);
  });

  it('还在初始化的插件在取消信号的监听里再调 stop()：拿到同一个完成对象，不重复启动停机（规则 2、16）', async () => {
    const { app, lines } = capturingApp();
    apps.push(app);
    let nested: Promise<void> | undefined;
    void app.plugins.register(
      definePlugin({
        name: 'starting',
        uses: { lifecycle },
        apply: ({ lifecycle }) =>
          new Promise<void>(resolve => {
            lifecycle.use.signal.addEventListener('abort', () => {
              nested = app.stop();
              resolve();
            });
          }),
      }),
    );
    await sleep(0);
    expect(app.plugins.getPlugin('starting')?.state).toBe('activating');
    const stopping = app.stop();
    // 监听在停机的同步段里执行：这时根激活已被定下要关
    expect(nested).toBe(stopping);
    await stopping;
    expect(lines.filter(line => line === 'info:正在停止...')).toHaveLength(1);
  });

  it('「正在停止...」的日志回调里发起的五个管理动作（reload 带与不带新定义各一次）都被拒，条目照常随停机关闭（规则 16、17）', async () => {
    const { logger } = capturingLogger();
    let app: Kernel;
    const applied: string[] = [];
    const plain = (name: string) => definePlugin({ name, apply: () => void applied.push(name) });
    const asked: Record<string, false | Promise<boolean>> = {};
    logger.info = message => {
      if (message !== '正在停止...') return;
      asked.reload = app.plugins.reload('b');
      asked.redefine = app.plugins.reload('c', { definition: plain('c') });
      asked.enable = app.plugins.enable('off');
      asked.disable = app.plugins.disable('d');
      asked.unload = app.plugins.unload('u');
      asked.register = app.plugins.register(plain('late'));
    };
    app = new Kernel({ report: reportTo(logger) });
    apps.push(app);
    const original = plain('c');
    await Promise.all([
      app.plugins.register(plain('b')),
      app.plugins.register(original),
      app.plugins.register(plain('off'), undefined, { disabled: true }),
      app.plugins.register(plain('d')),
      app.plugins.register(plain('u')),
    ]);

    await app.stop();
    const answered: Record<string, boolean> = {};
    for (const [action, result] of Object.entries(asked)) answered[action] = await result;
    expect(answered).toEqual({
      reload: false,
      redefine: false,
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
    expect(app.plugins.getPlugin('c')?.definition).toBe(original);
    expect([...applied].sort()).toEqual(['b', 'c', 'd', 'u']);
  });

  it('stop 完成后再次 stop()：拿到的还是头一次那个已兑现的 Promise（规则 16）', async () => {
    const { app } = capturingApp();
    apps.push(app);
    await app.plugins.register(definePlugin({ name: 'p', apply() {} }));
    const first = app.stop();
    await first;
    expect(app.stop()).toBe(first);
  });

  it('没有正在初始化的插件时 Promise.resolve().then(reload) 与 stop() 并行：reload=false 且停机后 disposed（规则 16、17）', async () => {
    const app = new Kernel({ report: reportTo(silentLogger()) });
    apps.push(app);
    await app.plugins.register(
      definePlugin({
        name: 'store',
        uses: { lifecycle },
        apply({ lifecycle: lc }) {
          lc.use.onDispose(() => {});
        },
      }),
    );
    expect(app.plugins.getPlugin('store')?.state).toBe('active');

    const reloadP = Promise.resolve().then(() => app.plugins.reload('store'));
    const stopP = app.stop();
    const reloaded = await reloadP;
    await stopP;
    const state = app.plugins.getPlugin('store')?.state;
    expect({ reloaded, state }, 'stop() 同步进入停机态，微任务窗口内 reload 必须被拒').toEqual({
      reloaded: false,
      state: 'disposed',
    });
  });

  it('停机中消费者清理期间 unload 提供者：立即 false，不去等正在关的那一次，消费者清理时仍写得进提供者（规则 13、16）', async () => {
    const { app } = capturingApp();
    apps.push(app);
    const store = defineService<Box>('sf-dispose-unl');
    const saved: string[] = [];
    const entered = deferred();
    const hold = deferred();
    await app.plugins.register(
      definePlugin({
        name: 'store',
        uses: { provide, lifecycle },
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
    await app.plugins.register(
      definePlugin({
        name: 'writer',
        uses: { store, lifecycle },
        apply({ store, lifecycle }) {
          lifecycle.use.onDispose(async () => {
            entered.resolve();
            await hold.promise;
            store.use.save('writer:last');
          });
        },
      }),
    );
    expect(app.plugins.getPlugin('store')?.state).toBe('active');
    const stopping = app.stop();
    await entered.promise;
    // 消费者的清理还卡着：unload 若去等正在关的 store 就回不来，与一轮宏任务比快
    const unloaded = await Promise.race([
      app.plugins.unload('store'),
      new Promise<'still waiting'>(resolve => setImmediate(() => resolve('still waiting'))),
    ]);
    hold.resolve();
    const outcome = await Promise.race([stopping.then(() => 'ok' as const), sleep(4000).then(() => 'hung' as const)]);
    expect({ outcome, unloaded, saved }, 'unload 应立即 false，停机照常完成，writer 清理时写得进去').toEqual({
      outcome: 'ok',
      unloaded: false,
      saved: ['writer:last'],
    });
  });
});
