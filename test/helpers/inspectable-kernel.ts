import { vi } from 'vitest';
import { Kernel, type KernelOptions } from '../../packages/kernel/src/index.js';
import type { Activation } from '../../packages/kernel/src/orchestration/activation.js';
import { ActivationHost } from '../../packages/kernel/src/orchestration/activation-host.js';

const hosts = new WeakMap<object, ActivationHost>();

/** 白盒：记下 make 建出的对象里那个内核的装配器。内核没有给测试读内部状态的方法 */
export function inspectable<T extends object>(make: () => T): T {
  let host: ActivationHost | undefined;
  const bind = ActivationHost.prototype.bind;
  const spy = vi.spyOn(ActivationHost.prototype, 'bind').mockImplementation(function (this: ActivationHost, ...args) {
    host ??= this;
    return bind.apply(this, args);
  });
  try {
    // 内核的构造是同步调用；捕获与恢复之间没有 await，不跨测试持有 spy。
    const made = make();
    if (!host) throw new Error('没有建出 ActivationHost');
    hosts.set(made, host);
    return made;
  } finally {
    spy.mockRestore();
  }
}

/** 白盒测试观察真实内核的装配器 */
export function createInspectableKernel(options: KernelOptions): Kernel {
  return inspectable(() => new Kernel(options));
}

export function activationHost(app: object): ActivationHost {
  const host = hosts.get(app);
  if (!host) throw new Error('白盒观测需要 createInspectableKernel 或 createInspectableApp 建的对象');
  return host;
}

export function rootActivation(app: object): Activation {
  return activationHost(app).root;
}

/** 白盒：此刻在册的插件激活（关完的已除名），不含根 */
export function pluginActivations(app: object): Activation[] {
  const host = activationHost(app);
  return [...host.owners.values()].filter(activation => activation !== host.root);
}

/** 白盒：这个实例 id 此刻在册的激活；宿主侧 getPlugin 只交快照，不带内部记录 */
export function activationOf(app: object, instanceId: string): Activation | undefined {
  return pluginActivations(app).find(activation => activation.id === instanceId);
}
