import { vi } from 'vitest';
import { App, type AppOptions } from '../../packages/core/src/index.js';
import type { Activation } from '../../packages/kernel/src/orchestration/activation.js';
import { ActivationHost } from '../../packages/kernel/src/orchestration/activation-host.js';

const hosts = new WeakMap<App, ActivationHost>();

/** 白盒测试观察真实 App 的装配器；生产 App 没有给测试读内部状态的方法。 */
export function createInspectableApp(options: AppOptions): App {
  let host: ActivationHost | undefined;
  const bind = ActivationHost.prototype.bind;
  const spy = vi.spyOn(ActivationHost.prototype, 'bind').mockImplementation(function (this: ActivationHost, ...args) {
    host ??= this;
    return bind.apply(this, args);
  });
  try {
    // App 构造为同步调用；捕获与恢复之间没有 await，不跨测试持有 spy。
    const app = new App(options);
    if (!host) throw new Error('App 未创建 ActivationHost');
    hosts.set(app, host);
    return app;
  } finally {
    spy.mockRestore();
  }
}

export function activationHost(app: App): ActivationHost {
  const host = hosts.get(app);
  if (!host) throw new Error('白盒观测需要 createInspectableApp 创建的 App');
  return host;
}

export function rootActivation(app: App): Activation {
  return activationHost(app).root;
}

/** 白盒：此刻在册的插件激活（关完的已除名），不含根 */
export function pluginActivations(app: App): Activation[] {
  const host = activationHost(app);
  return [...host.owners.values()].filter(activation => activation !== host.root);
}

/** 白盒：这个实例 id 此刻在册的激活；宿主侧 getPlugin 只交快照，不带内部记录 */
export function activationOf(app: App, instanceId: string): Activation | undefined {
  return pluginActivations(app).find(activation => activation.id === instanceId);
}
