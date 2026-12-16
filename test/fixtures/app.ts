import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfigNotes } from '../../packages/core/src/config-store.js';
import {
  type ConfigProvider,
  type ConfigStore,
  createConfigStore,
  type SecretStoreInit,
} from '../../packages/core/src/config-store.js';
import { installHostConfig } from '../../packages/core/src/host-config.js';
import { App, type ConfigDocument, type Logger, type PluginDefinition } from '../../packages/core/src/index.js';
import type { PluginDiscoveryOptions } from '../../packages/core/src/plugin-discovery.js';
import { createFsYamlConfigProvider } from '../../packages/runtime/src/providers.js';
import { DefaultLogger, type LogHub, type LogLevel } from '../../packages/schema-log/src/index.js';
import { silentLogger } from '../helpers/silent-logger.js';

/**
 * 测试用配置构造工具：`tempConfig(yaml)` 写一个临时 yaml 文件并返回配置快照、provider 与清理句柄，
 * 适合需要 `config.save()` 写回 yaml 的集成测试。要看 provider 的日志时给 `logger`。
 */

/** 没有任何说明：只管值与文件读写的用例落盘时用 */
export const NO_NOTES: ConfigNotes = { header: [], keys: [] };

/** 不同步配置的发现驱动：登记时配置照文档里的原样取 */
export const NO_CONFIG_SYNC: PluginDiscoveryOptions = { prepare: () => () => {}, settle() {} };

export interface TempConfigHandle {
  path: string;
  config: Partial<ConfigDocument>;
  provider: ReturnType<typeof createFsYamlConfigProvider>['provider'];
  cleanup: () => void;
}

export function tempConfig(yaml: string, logger: Logger = silentLogger()): TempConfigHandle {
  const dir = mkdtempSync(join(tmpdir(), 'aalis-app-'));
  const path = join(dir, 'aalis.config.yaml');
  writeFileSync(path, yaml);
  const { config, provider } = createFsYamlConfigProvider(path, logger);
  return {
    path,
    config,
    provider,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/**
 * 带配置文档的 App：与 start 同一装配（文档 → App → installHostConfig），供要用 host-config 的测试。
 * 文档缺省为 `{ logLevel: 'error', plugins: {} }`；`provider` 接落盘与外部变更；
 * `secrets` 给出宿主的密钥存储（不给时没有密钥存储，密钥照旧以明文留在文档里）。
 * 日志：给 `logger` 就用它；给 `logHub` 时按文档的 logLevel 写进这个中枢（根 scope 是 `app`）；都不给时不写。
 * 登记插件时 core 不再读文档：要按文档登记，用 {@link registerFromDoc}。
 */
export function hostedApp(
  doc: Partial<ConfigDocument> = {},
  options: { logger?: Logger; logHub?: LogHub; provider?: ConfigProvider; secrets?: SecretStoreInit } = {},
): { app: App; store: ConfigStore } {
  const { provider, secrets, logHub } = options;
  const store = createConfigStore({ logLevel: 'error', plugins: {}, ...doc }, provider, secrets);
  const logger =
    options.logger ?? (logHub ? new DefaultLogger('app', store.get('logLevel') as LogLevel, logHub) : silentLogger());
  const app = new App({ logger });
  installHostConfig(app, store);
  return { app, store };
}

/** 管理面与被测插件一起登记，配置取文档原值，停用标记按插件名读取。 */
export function panelBoot(app: App, store: ConfigStore, panel: PluginDefinition) {
  return async (...definitions: PluginDefinition[]) => {
    await Promise.all(
      [panel, ...definitions].map(definition =>
        app.plugins.register(definition, store.getPluginConfig(definition.name), undefined, {
          disabled: store.isPluginDisabled(definition.name),
        }),
      ),
    );
  };
}

/** 按文档登记：配置（解析密钥引用后）与禁用标记取自文档，与发现驱动的登记口径相同 */
export function registerFromDoc(
  app: App,
  store: ConfigStore,
  definition: PluginDefinition,
  instanceId = definition.name,
): false | Promise<true> {
  const { config } = store.resolvePluginConfig(instanceId, definition.configSchema);
  return app.plugins.register(definition, config, instanceId, {
    disabled: store.isPluginDisabled(instanceId),
  });
}
