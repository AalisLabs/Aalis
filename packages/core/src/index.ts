// ============================================================
// index.ts — @aalis/core 包根导出
//
// 通用运行层：把内核（@aalis/kernel）的导出原样带出，加上 App 与给插件的 `config`。插件与宿主都从这里引入。
// ============================================================

export * from '@aalis/kernel';
export { App, type AppOptions, config } from './app.js';
