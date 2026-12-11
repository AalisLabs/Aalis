// ============================================================
// index.ts — @aalis/core 包根导出：插件与宿主从这里引入。
// 内核（@aalis/kernel）的接口原样带出；App 就是内核的主类。
// ============================================================

export * from '@aalis/kernel';
export { Kernel as App, type KernelOptions as AppOptions } from '@aalis/kernel';
