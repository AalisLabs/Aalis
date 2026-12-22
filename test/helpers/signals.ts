import type { KernelSignal, Report } from '../../packages/kernel/src/index.js';

/** 收下内核往外报的每一条，按先后放进 signals */
export function recordSignals(): { report: Report; signals: KernelSignal[] } {
  const signals: KernelSignal[] = [];
  return { signals, report: signal => void signals.push(signal) };
}

/** 说「出了问题」的代号：内核吞掉了错误、拒收了登记，或互相等的一组只能一起关 */
const FAULTS: ReadonlySet<KernelSignal['code']> = new Set([
  'plugin-register-invalid',
  'plugin-reload-invalid',
  'instance-occupied',
  'activation-failed',
  'required-cycle',
  'registration-refused',
  'registration-failed',
  'follow-failed',
  'watch-failed',
  'cleanup-failed',
  'cleanup-late',
  'withdraw-threw',
  'withdraw-rejected',
]);

/** signals 里说「出了问题」的那些 */
export const faultsIn = (signals: readonly KernelSignal[]): KernelSignal[] => signals.filter(s => FAULTS.has(s.code));
