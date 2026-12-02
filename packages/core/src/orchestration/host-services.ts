// ============================================================
// host-services.ts — 插件管理服务的描述符
//
// App 在根激活上提供的普通调用型服务，管理类插件（WebUI、市场、CLI）在 uses 里声明后使用；
// 插件自己的配置视图是内置能力 `config`。配置文档（host-config）由宿主提供，不在这里。
// ============================================================

import type { PluginManagerService } from '../types/app.js';

import { defineService } from '../composition/descriptors.js';

/** 提供者形状同内置五项（身份 → 门面，bind 以本资源口的身份取）：watch 的订阅要归到调用方的激活 */
export const pluginsService = defineService<(identity: symbol) => PluginManagerService, PluginManagerService>(
  'plugins',
  port => port.provider(port.identity),
);
