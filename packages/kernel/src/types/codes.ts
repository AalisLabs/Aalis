// ============================================================
// codes.ts — 内核的代号：往外报的信号与抛出的失败（基础词汇，各层都可引用）
//
// 内核不写给人看的句子：每件事一个英文代号加数据，写成什么句子、记成什么级别由上一层定。能接着往下走的事经 report 报出去，
// 调用方要的结果给不出来的抛出去。
// ============================================================

/**
 * 内核往外报的一条：code 是什么事，instance 是说的是谁，其余是这个代号的数据。
 *
 * instance：一个插件实例的事（登记、启停、卸载、一次激活的经过、内核替它吞掉的错误；管理动作被拒的，是动作指向的那个 id）
 * 是它的实例 id，与登记位次同一个值；宿主根的与不针对某一个 id 的（内核起停、required 互相等的一组、没给实例 id 而定义或
 * 登记选项无效被拒的登记）是空串。error 是内核吞掉的原值，什么都可能是。
 */
export type KernelSignal = { instance: string } & (
  | { code: 'kernel-stopping' }
  | { code: 'kernel-stopped' }
  // 登记与管理动作
  | { code: 'plugin-registered'; disabled: boolean }
  | { code: 'plugin-register-invalid'; error: unknown }
  | { code: 'instance-occupied' }
  | { code: 'plugin-enabled' }
  | { code: 'plugin-disabled' }
  | { code: 'plugin-unloaded' }
  | { code: 'plugin-reload-invalid'; error: unknown }
  | {
      code: 'action-refused';
      action: 'register' | 'unload' | 'enable' | 'disable' | 'reload';
      reason: 'absent' | 'stopping' | 'unloading';
    }
  // 一次激活的经过
  | { code: 'plugin-activated' }
  | { code: 'activation-failed'; error: unknown }
  | { code: 'activation-waiting'; service: string }
  | { code: 'activation-superseded' }
  | { code: 'activation-aborted'; error: unknown }
  | { code: 'dependency-lost'; service: string }
  | { code: 'required-cycle'; instances: string[] }
  // 服务与登记
  | { code: 'service-registered'; service: string; entryId?: string }
  | { code: 'registration-refused'; kind: 'provide' | 'follow' | 'watch' | 'registrar'; service: string; key?: string }
  | { code: 'registration-failed'; service: string; key: string; error: unknown }
  | { code: 'follow-failed'; service: string; error: unknown }
  | { code: 'watch-failed'; service: string; error: unknown }
  // 清理与撤回。撤回的是 follow 的清理时给 service，经 registrar 登记的另给 key；是迟到登记的清理时给它登记时的 label
  | { code: 'cleanup-failed'; label?: string; index: number; error: unknown }
  | { code: 'cleanup-late'; label?: string }
  | { code: 'withdraw-threw'; service?: string; key?: string; label?: string; error: unknown }
  | { code: 'withdraw-rejected'; service?: string; key?: string; label?: string; error: unknown }
);

/** 内核往外报的出口。宿主给的实现不得抛错；它返回什么内核都不看、不等 */
export type Report = (signal: KernelSignal) => void;

/** 内核抛出的失败：每个代号带哪些数据。末一个不是抛出来的，是取消信号的原因 */
export type KernelFailure =
  // 服务
  | { code: 'service-unavailable'; service: string; consumer: string; provider?: string }
  | { code: 'exclusive-conflict'; service: string }
  | { code: 'provide-invalid-descriptor' }
  | { code: 'provide-empty-implementation'; service: string }
  | { code: 'provide-invalid-priority'; service: string; priority: number }
  | { code: 'service-name-empty' }
  | { code: 'builtin-unknown-identity'; service: string }
  // 插件定义
  | { code: 'plugin-uses-not-plain'; plugin: string }
  | { code: 'plugin-uses-reserved-key'; plugin: string; key: string }
  | { code: 'plugin-uses-invalid-descriptor'; plugin: string; key: string }
  | { code: 'plugin-apply-not-function'; plugin: string }
  // 取消信号的原因
  | { code: 'activation-closing'; instance: string };

/**
 * 一个失败写成的样子：message 是错误的消息，别的键（自己的、可枚举的）原样挂到错误上，内核不看；与这个代号的数据同名的以
 * 数据为准。别的键不得与错误对象自带的重名，值是 undefined 的也一样：code 与 name 由内核定，DOMException 的那些常量是只读的，
 * 写上去会抛错
 */
export type FailureWords = { message: string; code?: never; name?: never; [extra: string]: unknown };

/**
 * 一个失败写成的样子，由 {@link setFailureWords} 定
 * @internal
 */
export let wordsFor = (what: KernelFailure): FailureWords => ({ message: what.code });

/**
 * 定内核抛的错写成什么句子，不定时消息就是代号。由带出内核的那一层在装载时定一次，一份内核一处：definePlugin 与
 * defineService 在插件的模块装载时就会抛，那时还没有哪个内核实例能带着它。write 只看代号与数据、交回现成的数据，不得抛错
 */
export function setFailureWords(write: (what: KernelFailure) => FailureWords): void {
  wordsFor = write;
}

/**
 * 内核抛的错误：代号与数据挂在错误上，句子与另交回的由 {@link setFailureWords} 定的函数给。
 * 写成类而不是造错误的函数：V8 的调用栈不记子类的构造函数，从抛出的那一处起；栈只留十层，函数占掉的会把插件那一头截掉
 * @internal
 */
export class KernelError extends Error {
  constructor(what: KernelFailure) {
    const { message, ...extra } = wordsFor(what);
    super(message);
    Object.assign(this, extra, what);
  }
}
