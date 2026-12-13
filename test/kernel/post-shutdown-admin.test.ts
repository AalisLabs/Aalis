import { afterEach, describe, expect, it } from 'vitest';
import { definePlugin, defineService, Kernel, lifecycle, provide } from '../../packages/kernel/src/index.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { reportTo } from '../helpers/report-to.js';

// 停机一开始，在跑的激活就都被定下要关，各自按 required 的先后关完；管理动作不得抢关提供者。停机中、停机后五个管理动作
// 一律回 false、不改状态与定义，由 shutdown-regressions.test.ts 按各条目状态与两个阶段守。

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

interface Store {
  save(data: string): void;
}

function capturingApp(): { app: Kernel; warnings: string[] } {
  const warnings: string[] = [];
  const logger: Logger = {
    debug: (...a: unknown[]) => void warnings.push(`debug:${a.map(String).join(' ')}`),
    info() {},
    warn: (...a: unknown[]) => void warnings.push(a.map(String).join(' ')),
    error: (...a: unknown[]) => void warnings.push(`error:${a.map(String).join(' ')}`),
    child: () => logger,
  };
  const app = new Kernel({ report: reportTo(logger) });
  apps.push(app);
  return { app, warnings };
}

/**
 * 停机并限时等它落定。afterStop 在 stop() 返回的那一刻跑：已进入停机态（管理动作一律被拒）、在跑的激活都已被定下要关；
 * 它返回的 Promise 也一并等。
 */
async function stopWithin(app: Kernel, afterStop: () => unknown): Promise<'ok' | 'hung'> {
  const stopping = app.stop();
  const during = afterStop();
  return Promise.race([
    Promise.all([stopping, during]).then(() => 'ok' as const),
    new Promise<'hung'>(r => setTimeout(() => r('hung'), 2000)),
  ]);
}

async function storeAndWriter(
  app: Kernel,
  onWriterDispose?: () => void | Promise<void>,
): Promise<{ saved: string[]; log: string[] }> {
  const saved: string[] = [];
  const log: string[] = [];
  const store = defineService<Store>('psa-store');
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
          log.push('store-closed');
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
          if (onWriterDispose) await onWriterDispose();
          store.use.save('writer:last');
          log.push('writer-dispose');
        });
      },
    }),
  );
  expect(app.plugins.getPlugin('store')?.state).toBe('active');
  expect(app.plugins.getPlugin('writer')?.state).toBe('active');
  return { saved, log };
}

describe('停机已开始、插件还没开始关', () => {
  it('await disable 提供者：消费者 onDispose 里仍调得到提供者（规则 13、16）', async () => {
    const { app } = capturingApp();
    const { saved, log } = await storeAndWriter(app);
    const during = async () => {
      log.push('stopping');
      await app.plugins.disable('store');
      log.push('disabled');
    };
    expect(await stopWithin(app, during)).toBe('ok');
    expect(saved, `log=${log.join('>')}`).toEqual(['writer:last']);
    expect(log.indexOf('stopping')).toBeLessThan(log.indexOf('writer-dispose'));
  });

  it('不等结果的 unload 提供者：消费者 onDispose 里仍调得到提供者（规则 13、16）', async () => {
    const { app } = capturingApp();
    const { saved, log } = await storeAndWriter(app);
    const during = () => {
      log.push('stopping');
      void app.plugins.unload('store');
    };
    expect(await stopWithin(app, during)).toBe('ok');
    expect(saved, `log=${log.join('>')}`).toEqual(['writer:last']);
  });

  it('reload 提供者：返回 false、不重建，停机照常关掉原实例（规则 13、16、17）', async () => {
    const { app, warnings } = capturingApp();
    const saved: string[] = [];
    const log: string[] = [];
    const store = defineService<Store>('psa-stop-bnc');
    let gen = 0;
    await app.plugins.register(
      definePlugin({
        name: 'store',
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          const my = ++gen;
          let closed = false;
          provide.use(store, {
            save(data) {
              if (closed) throw new Error(`store#${my} 已关闭`);
              saved.push(`#${my}:${data}`);
            },
          });
          lifecycle.use.onDispose(() => {
            closed = true;
            log.push(`closed#${my}`);
          });
        },
      }),
    );
    await app.plugins.register(
      definePlugin({
        name: 'writer',
        uses: { store, lifecycle },
        apply({ store, lifecycle }) {
          lifecycle.use.onDispose(() => {
            log.push('writer-dispose');
            store.use.save('writer:last');
          });
        },
      }),
    );
    let reloaded: boolean | undefined;
    const during = async () => {
      reloaded = await app.plugins.reload('store');
    };
    expect(await stopWithin(app, during)).toBe('ok');
    expect(reloaded).toBe(false);
    expect(
      warnings.some(x => x.startsWith('debug:') && x.includes('reload: 插件 "store" 处于停机态')),
      warnings.join(' | '),
    ).toBe(true);
    expect(gen).toBe(1);
    expect(app.plugins.getPlugin('store')?.state).toBe('disposed');
    expect(log.indexOf('writer-dispose'), `log=${log.join('>')}`).toBeGreaterThanOrEqual(0);
    expect(log.indexOf('closed#1'), `log=${log.join('>')}`).toBeGreaterThan(log.indexOf('writer-dispose'));
    expect(
      saved.some(x => x.endsWith('writer:last')),
      `saved=${saved.join(',')}`,
    ).toBe(true);
  });

  it('register：返回 false，apply 不执行（规则 16）', async () => {
    const { app, warnings } = capturingApp();
    await app.plugins.register(definePlugin({ name: 'p', apply() {} }));
    let accepted: boolean | undefined;
    let apply = 0;
    const during = async () => {
      accepted = await app.plugins.register(
        definePlugin({
          name: 'latecomer',
          apply() {
            apply++;
          },
        }),
      );
    };
    expect(await stopWithin(app, during)).toBe('ok');
    expect(accepted).toBe(false);
    expect(apply).toBe(0);
    expect(app.plugins.getPlugin('latecomer')).toBeUndefined();
    expect(
      warnings.some(x => x.startsWith('debug:') && x.includes('latecomer') && x.includes('停机')),
      warnings.join(' | '),
    ).toBe(true);
  });

  it('宿主 provide：按正在关的激活拒收登记的规则忽略、不抛，同一次激活只 warn 一条、点名头一条被拒的（规则 2、16）', async () => {
    const { app, warnings } = capturingApp();
    const extra = defineService<{ n: number }>('psa-late-prov');
    const second = defineService<{ n: number }>('psa-late-prov-2');
    const { provide: hostProvide } = app.bind({ provide });
    let threw: string | false = false;
    const during = () => {
      try {
        hostProvide.use(extra, { n: 1 });
        hostProvide.use(second, { n: 2 });
      } catch (err) {
        threw = err instanceof Error ? err.message : String(err);
      }
    };
    expect(await stopWithin(app, during)).toBe('ok');
    expect(threw).toBe(false);
    expect(
      warnings.filter(x => x.includes('不再收新的登记')),
      warnings.join(' | '),
    ).toEqual(['激活 "root" 正在关，不再收新的登记（头一条被拒的是 provide("psa-late-prov")）']);
  });
});

describe('停机中的 unload（规则 13、16、17）', () => {
  it('停机进行中外部 await unload、之后才放开消费者的清理：消费者 onDispose 里仍调得到提供者、unload 立即 false', async () => {
    // 停机一开始 store 就被定下要关、记成被停机关掉，等写入方关完才开始关。这时的 unload 若照「已有卸载在途」去等它关完，
    // 要等写入方的清理放开才回来（清理回调里 await 它的话就互等）：停机中的管理动作先判停机、立即返回 false，由停机关掉它。
    const { app } = capturingApp();
    const hold = deferred();
    const entered = deferred();
    const saved = (
      await storeAndWriter(app, async () => {
        entered.resolve();
        await hold.promise;
      })
    ).saved;

    let state: string | undefined;
    let unloaded: boolean | 'still waiting' | undefined;
    const outcome = await stopWithin(app, async () => {
      await entered.promise;
      state = app.plugins.getPlugin('store')?.state;
      try {
        // 消费者的清理还卡着：unload 若去等正在关的那一次就回不来，与一轮宏任务比快
        unloaded = await Promise.race([
          app.plugins.unload('store'),
          new Promise<'still waiting'>(resolve => setImmediate(() => resolve('still waiting'))),
        ]);
      } finally {
        hold.resolve();
      }
    });

    expect({ state, outcome, unloaded, saved }).toEqual({
      state: 'deactivating',
      outcome: 'ok',
      unloaded: false,
      saved: ['writer:last'],
    });
  });
});
