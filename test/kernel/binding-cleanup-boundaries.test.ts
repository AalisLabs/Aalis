import { describe, expect, it } from 'vitest';
import { definePlugin, defineService, optional, provide } from '../../packages/kernel/src/index.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { closeActivations, createActivationFixture, spawnActivation } from '../helpers/activation.js';
import { createInspectableKernel, pluginActivations } from '../helpers/inspectable-kernel.js';
import { reportTo } from '../helpers/report-to.js';

/** 让手头排着的微任务都跑完：之后还没发生的，是在等别的事落定 */
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

describe('binding cleanup boundaries', () => {
  it('手动撤回的回调里把这次激活定下要关：关闭等这次撤回交回的异步结果落定（规则 3）', async () => {
    const { host, activation } = createActivationFixture({ id: 'consumer' });
    let release!: () => void;
    const pending = new Promise<void>(resolve => {
      release = resolve;
    });
    let closing!: Promise<void>;
    // 提供者交回的撤回把这次激活定下要关，再交回一个还没落定的 Promise
    const descriptor = defineService<object, { off(): void }>('manual-close', port => ({
      off: port
        .registrar<string>({
          key: item => item,
          register: () => () => {
            closing = closeActivations(host, activation);
            return pending;
          },
        })
        .add('item'),
    }));
    host.bind(host.root, { provide }).provide.use(descriptor, {});
    const { bound } = host.bind(activation, { bound: descriptor });
    bound.use.off();
    let closed = false;
    const observed = closing.then(() => {
      closed = true;
    });
    await tick();
    const premature = closed;
    release();
    await observed;
    await closeActivations(host, host.root);
    expect(premature).toBe(false);
  });

  it('跟随者的清理返回读 then 就抛错的对象：不挡别的跟随者换到新提供者，关闭照常清干净（规则 11；接口约定「follow 交出的句柄」）', async () => {
    const { host, activation } = createActivationFixture({ id: 'consumer' });
    const service = defineService<{ label: string }>('cleanup-result');
    const first = spawnActivation(host, 'first');
    const second = spawnActivation(host, 'second');
    const offA = host.bind(first, { provide }).provide.use(service, { label: 'A' });
    const { ref } = host.bind(activation, { ref: service });
    const active = new Set<string>();
    ref.follow(() => () => ({
      // biome-ignore lint/suspicious/noThenProperty: deliberate malformed thenable tests cleanup isolation
      get then() {
        throw new Error('then getter failed');
      },
    }));
    ref.follow(provider => {
      active.add(provider.label);
      return () => {
        active.delete(provider.label);
      };
    });
    host.bind(second, { provide }).provide.use(service, { label: 'B' }, { priority: 1 });
    offA();
    const during = [...active];
    await closeActivations(host, activation, first, second, host.root);
    expect({ during, after: [...active] }).toEqual({ during: ['B'], after: [] });
  });

  it.each(['follow', 'registrar'] as const)('%s：清理交回的自定义 thenable 只被接一次（规则 3）', async mode => {
    const { host, activation } = createActivationFixture({ id: 'consumer' });
    let executions = 0;
    const cleanup = {
      // biome-ignore lint/suspicious/noThenProperty: explicit thenable verifies single Promise assimilation
      then(resolve: () => void) {
        executions++;
        resolve();
      },
    };
    const resource = defineService<object, { acquire(): void }>('cleanup-thenable', port => ({
      acquire: () => void port.registrar<string>({ key: item => item, register: () => () => cleanup }).add('item'),
    }));
    host.bind(host.root, { provide }).provide.use(resource, {});
    const bound = host.bind(activation, { resource }).resource;
    if (mode === 'follow') bound.follow(() => () => cleanup);
    else bound.use.acquire();
    await closeActivations(host, activation);
    await closeActivations(host, host.root);
    expect(executions).toBe(1);
  });

  it.each([
    'sync',
    'async',
  ] as const)('%s watch callback failure does not strand a closed plugin identity（规则 4）', async failure => {
    const warnings: unknown[][] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn: (...args) => void warnings.push(args),
      error: (...args) => void warnings.push(args),
      child: () => logger,
    };
    const app = createInspectableKernel({ report: reportTo(logger) });
    const service = defineService('notification-cleanup');
    const definition = definePlugin({
      name: 'worker',
      uses: { provide },
      apply({ provide }) {
        provide.use(service, {});
      },
    });
    let fail = false;
    app.bind({ worker: optional(service) }).worker.watch(() => {
      if (!fail) return;
      const error = new Error(`${failure} notification failure`);
      if (failure === 'sync') throw error;
      return Promise.reject(error);
    });
    try {
      await app.plugins.register(definition);
      const [oldActivation] = pluginActivations(app);
      fail = true;
      await expect(app.plugins.unload('worker')).resolves.toBe(true);
      expect(pluginActivations(app)).not.toContain(oldActivation);
      await expect(app.plugins.register(definition)).resolves.toBe(true);
      expect(pluginActivations(app).map(activation => activation.id)).toEqual(['worker']);
      expect(warnings.flat().map(String).join(' ')).toContain(`${failure} notification failure`);
    } finally {
      fail = false;
      await app.stop();
    }
  });
});
