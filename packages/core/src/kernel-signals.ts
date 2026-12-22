// ============================================================
// kernel-signals.ts — 内核往外报的信号记成什么日志：级别与句子
//
// 内核只给代号与数据（见 KernelSignal）。日志取原文，这些句子不进字典。少写一个代号编译不过：switch 走完没有返回值。
// ============================================================

import type { KernelSignal } from '@aalis/kernel';
import type { LogLevel } from '@aalis/schema-log';

/** 内核报的一条记成的日志：级别、正文，内核吞掉的错误原样跟在后面 */
export function signalLine(signal: KernelSignal): [level: LogLevel, message: string, ...args: unknown[]] {
  const { instance } = signal;
  switch (signal.code) {
    case 'kernel-stopping':
      return ['info', '正在停止...'];
    case 'kernel-stopped':
      return ['info', '已停止'];
    case 'plugin-registered':
      return ['info', `插件已注册${signal.disabled ? '(停用)' : ''}: ${instance}`];
    case 'plugin-register-invalid':
      return ['error', '插件的定义或登记选项无效，拒绝注册:', signal.error];
    case 'instance-occupied':
      return ['warn', `实例 id "${instance}" 已被占用，跳过`];
    case 'plugin-enabled':
      return ['info', `插件已启用: ${instance}`];
    case 'plugin-disabled':
      return ['info', `插件已停用: ${instance}`];
    case 'plugin-unloaded':
      return ['info', `插件已卸载: ${instance}`];
    case 'plugin-reload-invalid':
      return ['warn', `reload: 插件 "${instance}" 的新定义无效，不重载:`, signal.error];
    // 不是故障：调用方常在探测，停机中的请求常见于收尾路径
    case 'action-refused':
      return ['debug', `${signal.action}: 插件 "${instance}" ${REFUSED[signal.reason]}`];
    case 'plugin-activated':
      return ['info', `插件已激活: ${instance}`];
    case 'activation-failed':
      return ['error', `插件 "${instance}" 激活失败:`, signal.error];
    case 'activation-waiting':
      return [
        'debug',
        `插件 "${instance}" 初始化期间 required 服务不可用（缺 "${signal.service}"），清理后等待依赖恢复`,
      ];
    case 'activation-superseded':
      return ['debug', `插件 "${instance}" 激活期间已被定下要关，本次激活不再写结局`];
    case 'activation-aborted':
      return ['debug', `插件 "${instance}" 激活中止，此前已被定下要关:`, signal.error];
    case 'dependency-lost':
      return ['info', `依赖 "${signal.service}" 不可用，插件回到等待: ${instance}`];
    case 'required-cycle':
      return [
        'warn',
        `关闭先后：required 依赖互相等 [${signal.instances.join(', ')}]，这几个一起开始关，各自清理时对方的服务已不在`,
      ];
    case 'service-registered':
      return ['debug', `服务已注册: ${signal.service}${signal.entryId === undefined ? '' : `（${signal.entryId}）`}`];
    case 'registration-refused':
      return ['warn', `激活 "${instance || 'root'}" 正在关，不再收新的登记（头一条被拒的是 ${refused(signal)}）`];
    case 'registration-failed':
      return ['warn', `${signal.service} 登记 "${signal.key}" 失败（保留待重试）:`, signal.error];
    case 'follow-failed':
      return ['warn', `${signal.service} 跟随回调抛错（订阅保持，等下次提供者变更）:`, signal.error];
    case 'watch-failed':
      return ['warn', `${signal.service} 的 watch 回调抛错（已忽略）:`, signal.error];
    case 'cleanup-failed':
      return ['warn', `清理 [${signal.label || `#${signal.index}`}] 抛错（已忽略）:`, signal.error];
    case 'cleanup-late':
      return ['warn', `激活 "${instance || 'root'}" 已过了这一段，${lateCleanup(signal.label)} 就地执行`];
    case 'withdraw-threw':
      return ['warn', `${withdrawn(signal)} 撤回抛错（已忽略）:`, signal.error];
    case 'withdraw-rejected':
      return ['warn', `${withdrawn(signal)} 撤回拒绝（已忽略）:`, signal.error];
  }
}

type SignalOf<C extends KernelSignal['code']> = Extract<KernelSignal, { code: C }>;

const REFUSED: Record<SignalOf<'action-refused'>['reason'], string> = {
  absent: '不在注册表',
  stopping: '处于停机态',
  unloading: '卸载在途',
};

/** 被拒收的登记怎么称呼 */
function refused({ kind, service, key }: SignalOf<'registration-refused'>): string {
  switch (kind) {
    case 'provide':
      return `provide("${service}")`;
    case 'follow':
      return `${service} 的跟随`;
    case 'watch':
      return `${service} 的 watch`;
    case 'registrar':
      return `${service} 登记 "${key}"`;
  }
}

/** 撤回的那一项怎么称呼 */
function withdrawn({ service, key, label }: SignalOf<'withdraw-threw' | 'withdraw-rejected'>): string {
  if (service === undefined) return lateCleanup(label);
  return key === undefined ? service : `${service} "${key}"`;
}

const lateCleanup = (label: string | undefined): string => `迟到登记的清理${label ? ` [${label}]` : ''}`;
