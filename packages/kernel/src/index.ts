// ============================================================
// index.ts — @aalis/kernel 包根导出，按内部分层分节（见 docs/design/kernel-contract.md 第八节）：
//   各节的先后由导入排序的分组定，与目录的分层一致：类型词汇、原语、往外报的出口、内置能力、服务描述符与插件定义、编排层。
// 清理链与资源记录、原语注册表、激活记录与 PluginManager 类不导出：插件与宿主拿到的是按激活绑定的能力，不是内部对象。
// 领域词汇（消息、工具、LLM 等）一律在各 @aalis/api-* 包，服务类型随描述符走，内核不认识任何业务类型。
// ============================================================

// ----- 通用数据契约 -----
export type { KernelFailureCode } from './types/failure.js';
export type { PluginManagerService, PluginStatusEntry } from './types/management.js';
export type { PluginEntry, PluginState } from './types/plugin.js';

// ----- 原语的数据契约（注册表本身不外露，登记一律经描述符与资源口） -----
export type { ServiceInfo, ServiceView } from './primitives/services.js';

// ----- 往外报的出口 -----
export type { Report, ReportLevel } from './infrastructure/report.js';

// ----- 内置能力 -----
export {
  type LifecycleCap,
  lifecycle,
  type PreferenceScope,
  type Provide,
  type ProvideOptions,
  provide,
  type ServiceKey,
  type Services,
  services,
} from './composition/builtins.js';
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

// ----- 编排层：插件管理与内核主类 -----
export { pluginsService } from './orchestration/host-services.js';
export { Kernel, type KernelOptions } from './orchestration/kernel.js';
