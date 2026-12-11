import { describe, expect, it } from 'vitest';
import { definePlugin, defineService, lifecycle, provide } from '../../packages/kernel/src/index.js';
import { closeActivations, spawnActivation } from '../helpers/activation.js';
import { deferred } from '../helpers/deferred.js';
import { activationHost, createInspectableKernel, rootActivation } from '../helpers/inspectable-kernel.js';
import { reportTo } from '../helpers/report-to.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 关闭路径的并发正确性
//
// 关闭标记在清理开始前就设上，若后来者凭它就当成已关完，清理其实还没完成：已定下要关的再定一次不另起关闭，等的是
// 同一次关闭，关完时清理已经完成。停机撞上进行中的 reload：使用方的清理仍先于它 required 的提供者开始关。
// ════════════════════════════════════════════════════════════

/** 让手头排着的微任务都跑完：之后还没发生的，是在等别的事落定 */
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

const store = defineService<{ write: () => void }>('__t:tr-store');

describe('激活的并发关闭', () => {
  it('关闭途中再定下一次：等的是同一次关闭，返回时清理已真正完成（规则 3）', async () => {
    const app = createInspectableKernel({ report: reportTo(silentLogger()) });
    const host = activationHost(app);
    const log: string[] = [];
    const started = deferred();
    const release = deferred();
    const activation = spawnActivation(host, 'slow');
    activation.resources.onDispose(async () => {
      log.push('flush-start');
      started.resolve();
      await release.promise;
      log.push('flush-done');
    });

    const first = closeActivations(host, activation);
    await started.promise;
    let secondDone = false;
    const second = closeActivations(host, activation).then(() => {
      secondDone = true;
    });
    await tick();
    expect(secondDone).toBe(false);
    release.resolve();
    await second;
    expect(log, '第二个调用返回时异步清理必须已完成').toEqual(['flush-start', 'flush-done']);
    await first;
    await app.stop();
  });

  it('插件激活已经开始关，再定下根：根等到它的清理落定才关完（规则 14）', async () => {
    const app = createInspectableKernel({ report: reportTo(silentLogger()) });
    const host = activationHost(app);
    const log: string[] = [];
    const started = deferred();
    const release = deferred();
    const root = rootActivation(app);
    const plugin = spawnActivation(host, 'plugin');
    plugin.resources.onDispose(async () => {
      started.resolve();
      await release.promise;
      log.push('plugin-flushed');
    });

    const pluginClosing = closeActivations(host, plugin); // 插件激活先自己开始关
    await started.promise;
    let rootDone = false;
    const rootClosing = closeActivations(host, root).then(() => {
      rootDone = true;
    });
    await tick();
    expect(rootDone).toBe(false);
    release.resolve();
    await rootClosing;
    expect(log, '根关完时插件激活的异步清理必须已完成').toEqual(['plugin-flushed']);
    await pluginClosing;
    await app.stop();
  });

  it('关完之后再定下要关：立即返回，不重跑清理', async () => {
    const app = createInspectableKernel({ report: reportTo(silentLogger()) });
    const host = activationHost(app);
    let runs = 0;
    const activation = spawnActivation(host, 'idempotent');
    activation.resources.onDispose(async () => {
      runs++;
    });
    await closeActivations(host, activation);
    await closeActivations(host, activation);
    await closeActivations(host, activation);
    expect(runs).toBe(1);
    await app.stop();
  });
});

describe('Kernel.stop 撞上进行中的 reload（规则 13）', () => {
  it('reload 进行中时停机，使用方照样先关：它落盘先于提供者的清理', async () => {
    const app = createInspectableKernel({ report: reportTo(silentLogger()) });
    const order: string[] = [];
    const flushing = deferred();
    const flushed = deferred();

    await app.plugins.register(
      definePlugin({
        name: 'prov',
        uses: { provide, lifecycle },
        apply({ provide: pub, lifecycle }) {
          pub.use(store, { write: () => order.push('write') });
          lifecycle.use.onDispose(() => {
            order.push('provider-closed');
          });
        },
      }),
    );
    await app.plugins.register(
      definePlugin({
        name: 'cons',
        uses: { store, lifecycle },
        apply({ store: storeRef, lifecycle }) {
          lifecycle.use.onDispose(async () => {
            flushing.resolve();
            await flushed.promise;
            // 落盘：此刻提供者必须还在（required 的服务在使用方清理时仍可调用）
            const alive = storeRef.present;
            order.push(alive ? 'consumer-flushed' : 'consumer-flush-FAILED');
            if (alive) storeRef.use.write();
          });
        },
      }),
    );
    // 被 reload 的第三个插件：停机时它的重启还在进行
    await app.plugins.register(definePlugin({ name: 'noisy', apply() {} }));
    expect(app.plugins.getPlugin('prov')?.state).toBe('active');
    expect(app.plugins.getPlugin('cons')?.state).toBe('active');
    expect(app.plugins.getPlugin('noisy')?.state).toBe('active');

    // 不 await：让 reload 还在进行时发起停机
    void app.plugins.reload('noisy');
    const stopping = app.stop();
    await flushing.promise;
    // 使用方的清理没落定：提供者还在等它，没开始关
    await tick();
    expect(order).toEqual([]);
    flushed.resolve();
    await stopping;

    expect(order).toEqual(['consumer-flushed', 'write', 'provider-closed']);
  });
});
