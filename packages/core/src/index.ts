// ============================================================
// index.ts — @aalis/core 包根导出
//
// 通用运行层：把内核（@aalis/kernel）的导出原样带出，加上 App、给插件的 `config` 与 `logger`、日志器的接口。
// 插件与宿主都从这里引入。
// ============================================================

export * from '@aalis/kernel';
export type { Logger } from '@aalis/schema-log';
export { App, type AppOptions, config, logger } from './app.js';
