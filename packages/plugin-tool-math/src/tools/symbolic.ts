import { fileURLToPath } from 'node:url';
import type { ProcessService } from '@aalis/api-process';
import type { BoundTools } from '@aalis/api-tools';
import type { LifecycleCap, ServiceSelection } from '@aalis/core';

/** 子进程脚本与本模块同目录、同扩展名：构建产物里是 .js，从源码跑（tsx、vitest）时是 .ts */
const CHILD = fileURLToPath(
  import.meta.url.endsWith('.ts')
    ? new URL('./symbolic-child.ts', import.meta.url)
    : new URL('./symbolic-child.js', import.meta.url),
);

/**
 * 子进程的老生代上限（MiB）。十来个字符的表达式（如 ones(15000, 15000)、zeros(1e8)）在时限之内就能造出几 GiB 的数据，撑到
 * 上限时 V8 中止子进程，宿主不受影响。本机实测载完 mathjs 堆用约 35 MiB，百万格的矩阵连同把它写成结果文字另用约
 * 110 MiB，取 256
 */
const HEAP_LIMIT_MB = 256;

/** 结果原文的上限：经标准输出交回，超过的部分 process 服务不收 */
const RESULT_LIMIT = 10 * 1024 * 1024;

/**
 * 子进程从起到退出的时限。开始算后的 2 秒由子进程自己管（见 symbolic-child）；这一项管整个子进程，起进程、载入 mathjs、读参数
 * 与写结果都算在内（本机起进程载入 mathjs 中位 0.3 秒），到时 process 服务杀掉它
 */
const PROCESS_TIME_LIMIT_MS = 10_000;

const operations = ['derivative', 'simplify', 'rationalize', 'expand', 'substitute', 'to_latex', 'evaluate'] as const;
export type SymbolicOperation = (typeof operations)[number];

const failure = (message: string): string => JSON.stringify({ error: `符号计算失败：${message}` });

/**
 * 符号计算工具（基于 mathjs）。
 *
 * 弥补 calculus 工具只能做数值近似的短板：求导、化简、有理化、变量代入、LaTeX 输出
 * 都是 LLM 自己手算最容易出错的部分（链式法则、分式通分、负号传播），交给 mathjs
 * 一次性算准并以多种形态（普通字符串 + LaTeX）返回。
 *
 * 不覆盖：
 * - 符号定积分（mathjs 不支持，需要 SymPy）
 * - 多元方程 solve（mathjs 只有数值 lusolve 和单变量根）
 * - 极限的 ε-δ 推理（仍需 LLM 自己分析路径）
 *
 * 很短的输入也可能算不完（如有理化 (x+1)^5）、造出几 GiB 的数据，所以每次调用经 process 服务起一个子进程算，有时限与内存
 * 上限、能被停下。
 */
export function registerSymbolicTools(
  tools: BoundTools,
  lifecycle: Pick<LifecycleCap, 'signal'>,
  /** process 服务的选择层，调用时现查 */
  proc: Pick<ServiceSelection<ProcessService>, 'present' | 'use'>,
): void {
  /**
   * 已排上的各次计算都了结（子进程退出，或排队中停下、没起子进程）时兑现。计算的子进程同一时刻至多一个：每个的堆上限是
   * HEAP_LIMIT_MB，模型一轮并行调几次时同时起几个就占几倍的内存
   */
  let computed: Promise<unknown> = Promise.resolve();

  /**
   * 在子进程里算一次，交回子进程算出的结果原文（开始算后超过 2 秒的由子进程交回超时）；结果超过上限、子进程撑到堆上限中止、
   * 到时限被杀时交回失败。子进程按先后一个接一个起，排在前面的都了结才起，排队的时间不算进时限。signal 断开或本插件关闭时排队中
   * 的不起子进程、在跑的由 process 服务停掉，都以中止原因失败
   */
  async function compute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    if (!proc.present) return failure('没有进程服务，算不了，请启用 @aalis/plugin-process-local');
    const stop = signal ? AbortSignal.any([signal, lifecycle.signal]) : lifecycle.signal;
    // 进来时已断开的不排队：已断开的信号不再发断开的事件，排上了就要等前面的都了结才失败
    stop.throwIfAborted();
    const before = computed;
    let settle!: () => void;
    computed = Promise.all([
      before,
      new Promise<void>(resolve => {
        settle = resolve;
      }),
    ]);
    try {
      // 等排在前面的都了结；其间 stop 断开就不等了，以中止原因失败（见 catch）
      await new Promise<void>((resolve, reject) => {
        stop.addEventListener('abort', reject);
        void before.then(() => {
          stop.removeEventListener('abort', reject);
          resolve();
        });
      });
      const { stdout, truncated } = await proc.use.execFile(
        process.execPath,
        [`--max-old-space-size=${HEAP_LIMIT_MB}`, CHILD],
        // 不继承宿主的环境（密钥在里面），node 跑这个脚本不用环境变量
        { input: JSON.stringify(args), env: {}, timeout: PROCESS_TIME_LIMIT_MS, signal: stop, maxBuffer: RESULT_LIMIT },
      );
      return truncated ? failure(`结果超过 ${RESULT_LIMIT / 1024 / 1024} MiB，请缩小规模`) : stdout;
    } catch {
      stop.throwIfAborted();
      // 子进程被杀或非 0 退出：撑满堆时 V8 中止整个子进程，到时限时 process 服务杀掉它
      return failure('计算占用的内存或时间超过上限，请简化表达式');
    } finally {
      settle();
    }
  }

  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'math_symbolic',
        description: [
          '符号代数工具（mathjs 解析树）。专治「链式法则容易出错、分式通分容易漏负号」等场景。',
          '操作：derivative(符号求导), simplify(化简), rationalize(分式合并为最简有理式),',
          'expand(展开多项式), substitute(变量代入后化简), to_latex(转 LaTeX), evaluate(给定变量值求数值).',
          '局限：不支持符号定积分、不支持多元方程 solve、不做极限推理。',
        ].join(' '),
        parameters: {
          type: 'object',
          properties: {
            operation: {
              type: 'string',
              enum: operations,
              description: '操作类型',
            },
            expression: {
              type: 'string',
              description: '数学表达式，例："x^2 + sin(x*y)"。变量名可任意 (x, y, t, theta...)，函数名同 mathjs。',
            },
            variable: {
              type: 'string',
              description: 'derivative 必填，求导自变量名 (如 "x")。其他操作忽略。',
            },
            order: {
              type: 'integer',
              description: 'derivative 阶数，默认 1。高阶通过重复求导实现。',
            },
            scope: {
              type: 'object',
              description:
                'substitute / evaluate 用：变量赋值表。值可以是数字或字符串表达式 (substitute 时建议传字符串保留符号)。例：{"x": 1, "y": "t+1"}',
              additionalProperties: true,
            },
          },
          required: ['operation', 'expression'],
          additionalProperties: false,
        },
      },
    },
    policy: { level: 0, confirm: false },
    parallel: true,
    handler: (args, ctx) => compute(args, ctx.signal),
  });
}
