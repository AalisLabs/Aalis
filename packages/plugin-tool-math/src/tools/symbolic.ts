import { Worker } from 'node:worker_threads';
import type { BoundTools } from '@aalis/api-tools';
import type { LifecycleCap } from '@aalis/core';

/** 一次计算的时限，从线程载完 mathjs、开始算时计；与 math_calculus 的时长预算相同 */
const TIME_LIMIT_MS = 2000;

/** 线程模块与本模块同目录、同扩展名：构建产物里是 .js，从源码跑（tsx、vitest）时是 .ts */
const WORKER_URL = import.meta.url.endsWith('.ts')
  ? new URL('./symbolic-worker.ts', import.meta.url)
  : new URL('./symbolic-worker.js', import.meta.url);

const operations = ['derivative', 'simplify', 'rationalize', 'expand', 'substitute', 'to_latex', 'evaluate'] as const;
export type SymbolicOperation = (typeof operations)[number];

const failure = (message: string): string => JSON.stringify({ error: `符号计算失败: ${message}` });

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
 * 很短的输入也可能算不完（如有理化 (x+1)^5），所以每次调用在新的工作线程里算，有时限、能被停下。
 */
export function registerSymbolicTools(tools: BoundTools, lifecycle: Pick<LifecycleCap, 'onDispose'>): void {
  // 还没退出的线程，每次激活一份：关闭时只终止本次激活起的，并等它们退出
  const live = new Set<Worker>();
  lifecycle.onDispose(async () => {
    await Promise.all([...live].map(worker => worker.terminate()));
  }, '符号计算的工作线程');

  /**
   * 在新线程里算一次，交回线程算出的结果原文；开始算后超过时限交回超时；线程出错、没交回结果就退出时交回失败；
   * signal 断开时以中止原因失败。都等线程退出后才落定
   */
  async function compute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const worker = new Worker(WORKER_URL, {
      workerData: args,
      // 不继承主线程的命令行选项：带 --input-type 等时线程起不来
      execArgv: [],
    });
    live.add(worker);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await new Promise<string>((resolve, reject) => {
        onAbort = () => reject(signal?.reason);
        signal?.addEventListener('abort', onAbort, { once: true });
        worker.on('message', (out: true | string) => {
          if (out !== true) resolve(out);
          else {
            const timeout = failure(`计算超时（超过 ${TIME_LIMIT_MS / 1000} 秒），请简化表达式`);
            timer = setTimeout(() => resolve(timeout), TIME_LIMIT_MS);
          }
        });
        worker.on('error', err => resolve(failure(err.message)));
        worker.on('exit', () => resolve(failure('计算线程已终止')));
      });
    } finally {
      // 先等线程退出：退出前已发出的「开始算」仍会送到，计时器要在那之后清
      await worker.terminate();
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      live.delete(worker);
    }
  }

  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'math_symbolic',
        description: [
          '符号代数工具（mathjs 解析树）。专治"链式法则容易出错、分式通分容易漏负号"等场景。',
          '操作: derivative(符号求导), simplify(化简), rationalize(分式合并为最简有理式),',
          'expand(展开多项式), substitute(变量代入后化简), to_latex(转 LaTeX), evaluate(给定变量值求数值).',
          '局限: 不支持符号定积分、不支持多元方程 solve、不做极限推理。',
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
              description: '数学表达式，例: "x^2 + sin(x*y)"。变量名可任意 (x, y, t, theta...)，函数名同 mathjs。',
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
                'substitute / evaluate 用：变量赋值表。值可以是数字或字符串表达式 (substitute 时建议传字符串保留符号)。例: {"x": 1, "y": "t+1"}',
              additionalProperties: true,
            },
          },
          required: ['operation', 'expression'],
          additionalProperties: false,
        },
      },
    },
    policy: { level: 0, confirm: false },
    handler: (args, ctx) => compute(args, ctx.signal),
  });
}
