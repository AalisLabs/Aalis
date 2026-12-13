// ============================================================
// failure.ts — 内核抛出的失败里带 code 的几种（基础词汇，各层都可引用）
// ============================================================

/**
 * 内核抛出的失败里带 `code` 的几种：普通 Error 挂上 `code` 与数据属性（Node 惯例），message 是给日志的中文诊断句；
 * 展示方按 code 给说明（内核不碰字典）。
 * - `exclusive-conflict`：服务为独占登记期间又登记同名提供者，或已有同名条目时以独占登记；`service`
 * - `service-unavailable`：业务句柄选不到提供者（name 为 `ServiceUnavailableError`）；`service`，钉住的那一家另给 `provider`
 */
export type KernelFailureCode = 'exclusive-conflict' | 'service-unavailable';
