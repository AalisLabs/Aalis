// ============================================================
// index.ts — @aalis/core 包根导出
//
// 通用运行层：把内核（@aalis/kernel）的导出原样带出，加上 App、给插件的 `config` 与 `logger`、日志器的接口，
// 以及不依赖平台的宿主件：配置文档与 host-config 服务、配置同步与热重载、插件发现、点出慢插件、带上限的停机，
// 连同这些宿主件提供或取用的服务的契约（host-config、host-config-notes、plugin-source）。内核只由本包引。
// 插件与宿主都从这里引入；Node 专有的宿主件在 @aalis/runtime。
// ============================================================

export * from '@aalis/kernel';
export type { Logger } from '@aalis/schema-log';
export { App, type AppOptions, config, logger } from './app.js';
export { describeConfig } from './config-notes.js';
export {
  type ConfigNotes,
  type ConfigProvider,
  type ConfigStore,
  createConfigStore,
  describeNonMapping,
  type KeyNote,
  type Persisted,
  type SecretProvider,
  type SecretStoreInit,
} from './config-store.js';
export {
  alignConfigFile,
  type ConfigSyncOptions,
  handleConfigChanged,
  installConfigHotReload,
  syncPluginDefaults,
  withPluginConfigSync,
} from './config-sync.js';
export { installHostConfig } from './host-config.js';
export * from './host-config-contract.js';
export * from './host-logs-contract.js';
export * from './host-restart-contract.js';
export * from './host-shutdown-contract.js';
export { liveSeats } from './live-seats.js';
export {
  createPluginDiscovery,
  moduleDefinitionOf,
  type PluginDescriptor,
  type PluginDiscovery,
  type PluginDiscoveryOptions,
  type PluginLoader,
} from './plugin-discovery.js';
export * from './plugin-source-contract.js';
export { reportSlowPlugins } from './slow-plugins.js';
export { stopWithin } from './stop.js';
