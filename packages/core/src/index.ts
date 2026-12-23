// ============================================================
// index.ts — @aalis/core 包根导出
//
// 通用运行层：把内核（@aalis/kernel）的导出原样带出，加上 App、给插件的 `config` 与 `logger`、日志器的接口，
// 以及宿主的装配 `createHost`：配置文档与 host-config 服务、配置同步与热重载、插件发现、点出慢插件、停机与重启的受理、
// 日志的交接都在它里面，平台只交来它才知道的那几样（HostPlatform）。这些宿主件提供或取用的服务的契约也在本包
// （host-config、host-config-notes、plugin-source、host-logs、host-restart、host-shutdown）。内核只由本包引。
// 插件与宿主都从这里引入；Node 专有的宿主件在 @aalis/runtime。
// ============================================================

export * from '@aalis/kernel';
export type { Logger } from '@aalis/schema-log';
export { App, type AppOptions, config, logger } from './app.js';
export {
  type ConfigNotes,
  type ConfigProvider,
  describeNonMapping,
  type KeyNote,
  type SecretProvider,
  type SecretStoreInit,
} from './config-store.js';
export type { ConfigSyncOptions } from './config-sync.js';
export { CORE_CONFIG_SCHEMA, CORE_RESTART_KEYS } from './core-config.js';
export {
  createHost,
  type Host,
  type HostPlatform,
  type PluginSourceDriver,
  type RestartStrategy,
} from './host.js';
export * from './host-config-contract.js';
export type { HostLogSource } from './host-logs.js';
export * from './host-logs-contract.js';
export * from './host-restart-contract.js';
export * from './host-shutdown-contract.js';
export { liveConfig } from './live-config.js';
export { liveSeats } from './live-seats.js';
export { moduleDefinitionOf, type PluginDescriptor, type PluginLoader } from './plugin-discovery.js';
export * from './plugin-source-contract.js';
