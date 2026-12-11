import { config, type Logger, lifecycle, logger, provide, services } from '../../packages/core/src/index.js';
import type { Activation } from '../../packages/kernel/src/orchestration/activation.js';
import { ActivationHost } from '../../packages/kernel/src/orchestration/activation-host.js';
import { ServiceContainer } from '../../packages/kernel/src/primitives/services.js';
import { silentLogger } from './silent-logger.js';

/** 真实内置能力装配；激活记录与插件能调用的能力保持分开。 */
export function bindActivationFixture(host: ActivationHost, activation: Activation) {
  return {
    host,
    activation,
    caps: host.bind(activation, { provide, services, lifecycle, logger, config }),
    ...host.runtime,
  };
}

/**
 * 把这些激活定下要关，等它们都关完。先后照内核的规则：required 别人所发布服务的先关完。要关根激活时，别的还活着的
 * 激活须一并给出（或先前已定下）
 */
export async function closeActivations(host: ActivationHost, ...batch: Activation[]): Promise<void> {
  host.order.decide(batch, silentLogger());
  await Promise.all(batch.map(activation => activation.closed));
}

/** 建一个插件激活：日志器按 id 从根派生，关完时不另做什么 */
export function spawnActivation(host: ActivationHost, id: string): Activation {
  return host.create(
    id,
    host.root.logger.child(id),
    () => {},
    () => {},
  );
}

export function createActivationFixture(options: { id?: string; logger?: Logger } = {}) {
  const log = options.logger ?? silentLogger();
  const host = new ActivationHost(new ServiceContainer(), log);
  const activation = options.id && options.id !== 'root' ? spawnActivation(host, options.id) : host.root;
  return bindActivationFixture(host, activation);
}
