// @aalis/runtime —— Aalis 默认 Node 宿主层（独立部署与 monorepo 自托管共用）
//
// 两种部署模型的加载器 + YAML 配置/重启策略 + 一行启动 start，以及日志 sink。日志器只产生 LogEntry，
// 染色/TTY/文件落盘全在本层。不依赖平台的宿主件（配置文档、配置同步、插件发现）在 @aalis/core。
//   - createNodeModulesPluginLoader：纯 npm 独立部署（从 node_modules 解析插件）
//   - createFsPluginLoader：monorepo 自托管（扫描 packages/ 目录）
//   - createHostLogs：host-logs 服务（读日志：文件日志里的历史 + 中枢的实时）
//   - createHostRestart：host-restart 服务（受理重启请求，交给重启策略）
//   - createFsYamlConfigProvider / createFsSecretsProvider / createProcessRespawnStrategy：YAML 配置与密钥文件 + 进程级重启
//   - start：组装以上 + 宿主件为实例并启动（带 options 开关，默认独立部署）
//   - install*/setup*：宿主件，供高级 opt-in 组装

export { type ConsoleSinkHandle, installConsoleSink } from './console-sink.js';
export {
  derivePaths,
  type HostArgs,
  HostArgsError,
  initDataDir,
  isDataDirInitialized,
  parseHostArgs,
  type ResolveDataDirInput,
  resolveDataDir,
} from './data-dir.js';
export { appendCrashLog, type FileLoggerHandle, setupFileLogger } from './file-logger.js';
export { createFsPluginLoader } from './fs-loader.js';
export { createHostLogs } from './host-logs.js';
export { logHub } from './log-hub.js';
export { createNodeModulesPluginLoader } from './node-modules-loader.js';
export { createFsSecretsProvider, createFsYamlConfigProvider } from './providers.js';
export {
  buildRespawnCommand,
  createHostRestart,
  createProcessRespawnStrategy,
  createServiceRestartStrategy,
  isRestartRollback,
  READY_MESSAGE,
  type RespawnOptions,
  type RestartStrategy,
  SERVICE_RESTART_EXIT_CODE,
} from './restart.js';
export { type StartOptions, start } from './start.js';
