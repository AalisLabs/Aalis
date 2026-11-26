// ============================================================
// index.ts — @aalis/core 包根导出，按内部分层分节（见 docs/design/core-contract.md 第八节）：
//   各节的先后由导入排序的分组定：类型词汇、原语、编排层，再是内置能力、服务描述符、插件定义与日志。
// 资源内核（kernel/）、原语注册表、激活记录与 PluginManager 类不导出：插件与宿主拿到的是按激活绑定的能力，不是内部对象。
// 领域词汇（消息、工具、LLM 等）一律在各 @aalis/api-* 包，服务类型随描述符走，core 不认识任何业务类型。
// ============================================================

// ----- 通用数据契约 -----
export {
  type AppService,
  type CoreFailureCode,
  type PluginEntry,
  type PluginManagerService,
  type PluginState,
  type PluginStatusEntry,
  parseInstanceId,
} from './types/index.js';

// ----- 原语的数据契约（注册表本身不外露，登记一律经描述符与资源口） -----
export type { SelectionBasis, ServiceInfo, ServiceView } from './primitives/services.js';

// ----- 编排层：应用骨架与插件管理 -----
export { App, type AppOptions } from './orchestration/app.js';
export { appService, pluginsService } from './orchestration/host-services.js';

// ----- 内置能力 -----
export {
  config,
  type LifecycleCap,
  lifecycle,
  logger,
  type PreferenceScope,
  type Provide,
  type ProvideOptions,
  provide,
  type ServiceKey,
  type Services,
  services,
} from './composition/core-services.js';
// ----- 服务描述符与按激活绑定 -----
export {
  type BindingPort,
  type BoundOf,
  type CheckedUses,
  defineService,
  type FollowCleanup,
  type OptionalUse,
  optional,
  type ProviderEntry,
  type ProviderOf,
  type Registrar,
  type ServiceDescriptor,
  type ServiceSelection,
  type Uses,
} from './composition/descriptors.js';
// ----- 插件定义 -----
export {
  definePlugin,
  type PluginDefinition,
  type PluginMeta,
} from './composition/plugin-definition.js';
// ----- 日志 -----
export {
  DefaultLogger,
  type LogEntry,
  type Logger,
  LogHub,
  type LogLevel,
} from './infrastructure/logger.js';
