// ============================================================
// host-services.ts — 插件管理服务的描述符
//
// Kernel 在根激活上提供的普通调用型服务，管理类插件（WebUI、市场）在 uses 里声明后使用。
// ============================================================

import type { PluginManagerService } from '../types/management.js';

import { builtin } from '../composition/builtins.js';

/** 提供者形状同内置三项（身份 → 门面，bind 以本资源口的身份取）：watch 的订阅要归到调用方的激活 */
export const pluginsService = builtin<PluginManagerService>('plugins');
