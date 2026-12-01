import { describe, expect, it, vi } from 'vitest';
import { closeActivations, createActivationFixture } from '../helpers/activation.js';
import { deferred } from '../helpers/deferred.js';

describe('同步重入的异步关闭观察者', () => {
  it('清理回调里再要求关同一次激活、只观察它关完：等的是同一次关闭，剩下的异步清理做完才落定', async () => {
    const { host, activation } = createActivationFixture({ id: 'reentrant-close' });
    const gate = deferred();
    const started = deferred();
    const trace: string[] = [];
    let observed = false;
    let completed = false;
    let observer: Promise<void> | undefined;

    activation.resources.onDispose(async () => {
      trace.push('cleanup:start');
      started.resolve();
      await gate.promise;
      trace.push('cleanup:end');
    });
    activation.resources.onDispose(() => {
      // 只登记完成观察者，不返回或 await 它，免得清理等自己
      observer = closeActivations(host, activation).then(() => {
        observed = true;
        trace.push('observer:done');
      });
    });

    const closing = closeActivations(host, activation).then(() => {
      completed = true;
    });
    const close = vi.spyOn(activation.resources, 'close');
    try {
      await started.promise;
      // 让出一轮宏任务：只绕微任务的工作都已做完，gate 仍关着
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(observer).toBeInstanceOf(Promise);
      expect(close, '重入不另起一次关闭').toHaveBeenCalledTimes(1);
      expect([...trace]).toEqual(['cleanup:start']);
      expect(observed).toBe(false);
      expect(completed).toBe(false);
    } finally {
      gate.resolve();
      await closing;
      await observer;
    }
    expect(trace).toEqual(['cleanup:start', 'cleanup:end', 'observer:done']);
    expect(observed).toBe(true);
    expect(completed).toBe(true);
  });
});
