import type { ServiceSelection } from '@aalis/kernel';
import { type ConfigSchema, type LiveConfigOf, liveConfigReader } from '@aalis/schema-config';
import type { Logger } from '@aalis/schema-log';
import type { OwnHostConfig } from './host-config-contract.js';

/**
 * 读配置里写了 `live` 的条目（改了当场生效、不重载插件）。插件在 apply 里调一次，`uses` 里声明 `config`、`logger` 与
 * `document: optional(ownHostConfig)`；交回的函数每次调用现读配置文档里本实例的那一段，宿主不提供配置文档时读运行态配置：
 *
 * ```ts
 * const live = liveConfig(configSchema, caps);
 * // 每次操作的开头读一次、存成局部变量，操作里都用它：中途改了配置，同一次操作前后仍是一个值
 * const { rangeQueryLimit } = live();
 * ```
 *
 * 不能用时现读的写法（见 {@link ConfigSchema} 的 live）在这里抛 TypeError，插件因此激活失败。坏值按 parseConfig 同一套处置，
 * 读到时告警，同一句只记一次。本实例的配置段被删掉、或换上的新版本里没有这一条时，还在跑的这一次激活读到的是默认值：
 * 短时间按默认值走就会做出收不回来的事的条目不要写 live
 */
export function liveConfig<S extends ConfigSchema>(
  schema: S,
  from: {
    config: ServiceSelection<Readonly<Record<string, unknown>>>;
    document: ServiceSelection<OwnHostConfig>;
    logger: ServiceSelection<Logger>;
  },
): () => LiveConfigOf<S> {
  const read = liveConfigReader(schema);
  const warned = new Set<string>();
  const once = {
    warn(message: string) {
      if (warned.has(message)) return;
      warned.add(message);
      from.logger.use.warn(message);
    },
  };
  return () => read(from.document.present ? from.document.use.get() : from.config.use, once);
}
