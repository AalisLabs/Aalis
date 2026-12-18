// 日志器的接口、日志记录的词汇、日志中枢与写进中枢的 Logger 实现。环境无关：只用 ES 标准库，不执行 I/O。

import { stringifyArg } from './render.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * 日志器：宿主注入给 App（`AppOptions.logger`）、插件经 `logger` 服务拿到的最小日志面。
 *
 * 实现须保证：四个日志方法与 `child` 不抛错，日志方法不返回 thenable（日志调用常被写成箭头函数的返回值，交回要等的地方）；
 * `child` 不带状态、可以随时被调用任意多次（App 每转交一条记在实例名下的内核报告、每装配一次声明了 `logger` 的激活，都向它要一次），
 * 交回的也是满足这些要求的 Logger。
 */
export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
  /** 派生带子作用域的 Logger */
  child(scope: string): Logger;
}

/** 一条日志记录。各订阅者收到的是同一个对象，日志中枢交出之前已把它冻结 */
export interface LogEntry {
  /** 进程内单调递增的稳定序号（每个 LogHub 实例独立计数）。用作下游 React/UI key 与分页 cursor。 */
  readonly seq: number;
  /** 本地时区 ISO-8601 时间戳（如 `2026-05-27T09:09:16.028+01:00`）。
   *  保留完整日期与偏移，便于人读与机器解析；sink 按需截取显示。 */
  readonly timestamp: string;
  readonly level: LogLevel;
  readonly scope: string;
  readonly message: string;
}

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

/**
 * 日志中枢：纯 pub-sub 通道。
 *
 * 设计原则：
 * - **零 I/O 知识**：LogHub 不感知 stdout / 文件 / TTY / 染色等任何渲染细节
 * - **不留历史**：只在分发期间暂存条目，已分发的条目不补发
 * - **写一次，多处订阅**：订阅者在回调里再记的日志排在当前条目之后，最外层的 `push` 返回前按顺序同步送完。
 *   每条只发给它开始分发时已订阅的 `onEntry` 订阅者，分发途中新订阅的
 *   不收这一条，途中退订的跳过；每次订阅一条，同一函数订阅两次各收一份、各自退订。单个订阅者抛错（含返回被拒的
 *   Promise）不影响其余订阅者，也不让日志调用抛出。订阅者本身就是日志的去处，它的失败无处可报，就此丢弃
 *
 * 中枢由宿主建，写进它的 Logger 与读它的 sink 拿的是同一个：一个进程里的宿主建一个，沙盒与集成测试各建各的。
 */
export class LogHub {
  #listeners = new Set<{ fn: (entry: LogEntry) => void }>();
  #pending: LogEntry[] = [];
  /** 单调递增的 entry seq；首条 = 0。 */
  #nextSeq = 0;

  /** 分配下一个 seq：日志器给要 push 的条目用；不经日志器自己写记录的一方（如崩溃记录）也从这里取，同一个中枢下不重号 */
  allocSeq(): number {
    return this.#nextSeq++;
  }

  onEntry(listener: (entry: LogEntry) => void): () => void {
    const subscription = { fn: listener };
    this.#listeners.add(subscription);
    return () => {
      this.#listeners.delete(subscription);
    };
  }

  /** 接收一条日志（Logger 内部调用） */
  push(entry: LogEntry): void {
    // 冻结之后才交出去：订阅者与排着它的各处（文件日志、补发历史的分界）看到的都是记下时的那一份
    if (this.#pending.push(Object.freeze(entry)) > 1) return;
    // 分发自己也会抛出（调用离栈上限很近时爆栈）：排队照样清空，留着的话此后每条都当成分发途中记的、只排队不送。
    // 带循环的分发另成一个方法：引擎把跑热的循环中途换成优化过的代码时也会爆栈，那时错误从整个方法抛出，方法自己的 finally 不执行
    try {
      this.#dispatch();
    } finally {
      this.#pending.length = 0;
    }
  }

  /** 把排着的逐条交给各订阅者，途中新记的接在后面 */
  #dispatch(): void {
    for (const current of this.#pending) {
      for (const sub of [...this.#listeners]) {
        if (!this.#listeners.has(sub)) continue;
        try {
          Promise.resolve(sub.fn(current)).catch(() => {});
        } catch {
          // 订阅者的失败无处可报
        }
      }
    }
  }
}

/**
 * 写进日志中枢的 Logger 实现：按级别过滤，把附加参数渲染进正文，成一条 {@link LogEntry} 推给 {@link LogHub}。
 */
export class DefaultLogger implements Logger {
  readonly #scope: string;
  readonly #minLevel: LogLevel;
  readonly #hub: LogHub;
  readonly #now: () => Date;

  /**
   * @param scope    日志作用域（构造前缀）
   * @param minLevel 最低输出级别
   * @param hub      写进哪个日志中枢
   */
  constructor(
    scope: string,
    minLevel: LogLevel,
    hub: LogHub,
    /**
     * 时钟：日志时间戳的唯一时间来源，缺省墙上时间。要按 App 固定时间戳（快照测试、回放），构造时传入，
     * 再作为 `AppOptions.logger` 注入；child 继承同一时钟。
     */
    now: () => Date = () => new Date(),
  ) {
    this.#scope = scope;
    this.#minLevel = minLevel;
    this.#hub = hub;
    this.#now = now;
  }

  child(scope: string): Logger {
    try {
      return new DefaultLogger(`${this.#scope}:${scope}`, this.#minLevel, this.#hub, this.#now);
    } catch {
      // 作用域拼出来超过引擎的字符串上限：记在本级的作用域下
      return this;
    }
  }

  debug(message: string, ...args: unknown[]): void {
    this.#log('debug', message, args);
  }

  info(message: string, ...args: unknown[]): void {
    this.#log('info', message, args);
  }

  warn(message: string, ...args: unknown[]): void {
    this.#log('warn', message, args);
  }

  error(message: string, ...args: unknown[]): void {
    this.#log('error', message, args);
  }

  #log(level: LogLevel, message: string, args: unknown[]): void {
    if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[this.#minLevel]) return;

    // 本地时区 ISO 时间戳（YYYY-MM-DDTHH:mm:ss.sss±HH:mm）——信息保真且贴近人读。
    // sink（console / WebUI）按显示需求自行截取，不在源头丢日期。
    const timestamp = formatLocalIso(this.#now());
    // 将额外参数（错误对象 / 上下文等）序列化并拼到 message 末尾，
    // 避免 sink 只读 message 时丢失错误细节。**保持运行时中立**：只用纯 ES
    // 原语，不依赖 node:util / window 等任何宿主 API。
    let text = message;
    try {
      if (args.length > 0) text = `${message} ${args.map(stringifyArg).join(' ')}`;
    } catch {
      // 拼出来超过引擎的字符串上限：附加参数不带，正文照记
    }
    const entry: LogEntry = {
      seq: this.#hub.allocSeq(),
      timestamp,
      level,
      scope: this.#scope,
      message: text,
    };
    this.#hub.push(entry);
  }
}

/**
 * 把 `Date` 渲染成本地时区 ISO-8601（带显式偏移），如：
 *   `2026-05-27T09:09:16.028+01:00` / `2026-05-27T00:09:16.028Z`（UTC）
 *
 * 设计：日志默认以"运维所在地"读，避免把伦敦同事的 09:00 印成 08:00；
 * 偏移段保证仍是合法 ISO-8601，下游解析器 (`new Date(...)`) 也能精确还原。
 * 偏移 0 时输出 `Z` 以贴近通用习惯。零运行时依赖。
 */
export function formatLocalIso(d: Date): string {
  const pad = (n: number, w = 2): string => String(n).padStart(w, '0');
  const offMin = -d.getTimezoneOffset();
  const sign = offMin >= 0 ? '+' : '-';
  const abs = Math.abs(offMin);
  const offStr = offMin === 0 ? 'Z' : `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}` +
    offStr
  );
}
