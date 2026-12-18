import { getEventListeners } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { ProcessService, SpawnOptions } from '../../packages/api-process/src/index.js';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { LocalProcessService } from '../../packages/plugin-process-local/src/index.js';
import { registerSymbolicTools } from '../../packages/plugin-tool-math/src/tools/symbolic.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { callWithin } from '../fixtures/tool-call.js';
import { within } from '../helpers/settling.js';

type Tool = Omit<RegisteredTool, 'pluginName'>;

/**
 * 登记 math_symbolic，交回工具、关掉这次激活的函数（断开它的信号）、每次起子进程时给 process 服务的选项，与子进程还有几个没退出、
 * 同时在跑的最多几个。process 服务是本机真的那个；withProcess 为假时不在
 */
function registered(withProcess = true): {
  tool: Tool;
  close: (reason: unknown) => void;
  options: SpawnOptions[];
  children: { running: number; peak: number };
} {
  let tool: Tool | undefined;
  const activation = new AbortController();
  const local = new LocalProcessService({} as never);
  const options: SpawnOptions[] = [];
  const children = { running: 0, peak: 0 };
  registerSymbolicTools(
    stubBoundTools({
      onRegister: t => {
        tool = t;
      },
    }),
    activation,
    withProcess
      ? {
          present: true,
          use: {
            execFile: async (cmd, args, opts = {}) => {
              options.push(opts);
              children.peak = Math.max(children.peak, ++children.running);
              try {
                return await local.execFile(cmd, args, opts);
              } finally {
                children.running--;
              }
            },
          } as ProcessService,
        }
      : {
          present: false,
          get use(): never {
            throw new Error('process 服务不在');
          },
        },
  );
  if (!tool) throw new Error('math_symbolic 未登记');
  return { tool, close: reason => activation.abort(reason), options, children };
}

// 调用都经 callWithin 限时：计算若在主线程上同步算，会占住事件循环，用例自己的时限打断不了，vm 的时限能。
// 时限只拦一直不回，不按耗时断言
const LIMIT = 30_000;

// ════════════════════════════════════════════════════════════
// 七种操作与各处报错交回的原文，与在主线程里算时相同
// ════════════════════════════════════════════════════════════

describe('math_symbolic 交回的结果', () => {
  const { tool } = registered();

  it.each(['', ' \t '])('变量代入拒绝空表达式 %j', async x => {
    const out = await callWithin(LIMIT, tool, { operation: 'substitute', expression: 'x', scope: { x } });
    expect(out.error).toMatch(/不能为空/);
  });

  it.each([
    [
      { operation: 'derivative', expression: 'x^2 + sin(x*y)', variable: 'x' },
      {
        expression: 'x^2 + sin(x*y)',
        variable: 'x',
        order: 1,
        derivative: '2 * x + y * cos(x * y)',
        latex: '2\\cdot x+ y\\cdot\\cos\\left( x\\cdot y\\right)',
      },
    ],
    [
      { operation: 'derivative', expression: 'x^3 + x', variable: 'x', order: 2 },
      { expression: 'x^3 + x', variable: 'x', order: 2, derivative: '6 * x', latex: '6\\cdot x' },
    ],
    [
      { operation: 'simplify', expression: '2x + 3x - (x+1)^2/(x+1)' },
      { expression: '2x + 3x - (x+1)^2/(x+1)', simplified: '4 * x - 1', latex: '4\\cdot x-1' },
    ],
    [
      { operation: 'rationalize', expression: '1/x + 1/(x+1)' },
      {
        expression: '1/x + 1/(x+1)',
        rationalized: '(2 * x + 1) / (x ^ 2 + x)',
        latex: '\\frac{2\\cdot x+1}{{ x}^{2}+ x}',
        variables: ['x'],
      },
    ],
    [
      { operation: 'expand', expression: '(x+1)*(x+2)' },
      { expression: '(x+1)*(x+2)', expanded: '3 * x + x ^ 2 + 2', latex: '3\\cdot x+{ x}^{2}+2' },
    ],
    [
      { operation: 'substitute', expression: 'x^2 + y', scope: { x: 't+1', y: 2 } },
      {
        expression: 'x^2 + y',
        scope: { x: 't+1', y: 2 },
        substituted: '(t + 1) ^ 2 + 2',
        latex: '{\\left(\\mathrm{t}+1\\right)}^{2}+2',
      },
    ],
    [
      { operation: 'to_latex', expression: 'sqrt(x)/2' },
      { expression: 'sqrt(x)/2', latex: '\\frac{\\sqrt{ x}}{2}', normalized: 'sqrt(x) / 2' },
    ],
    [
      { operation: 'evaluate', expression: 'x^2 + 1', scope: { x: 3, y: '2*3' } },
      { expression: 'x^2 + 1', scope: { x: 3, y: 6 }, value: 10 },
    ],
    [
      { operation: 'evaluate', expression: '1 inch to cm' },
      { expression: '1 inch to cm', scope: {}, value: '2.54 cm' },
    ],
    [{ operation: 'simplify', expression: '   ' }, { error: 'expression 不能为空' }],
    [{ operation: 'derivative', expression: 'x^2' }, { error: 'derivative 操作必须提供 variable' }],
    [{ operation: 'simplify', expression: '2x +* 3' }, { error: '符号计算失败: Value expected (char 5)' }],
    [{ operation: 'substitute', expression: 'x + 1' }, { error: 'substitute 需要 scope 提供变量赋值' }],
    [{ operation: 'evaluate', expression: 'x + 1', scope: { x: '1/0' } }, { error: 'scope.x 求值非有限数: Infinity' }],
    [{ operation: 'evaluate', expression: '1/0\n2' }, { error: '符号计算失败: 求值结果不是有限数' }],
    [
      { operation: 'evaluate', expression: '1\n2' },
      { expression: '1\n2', scope: {}, value: '[1, 2]' },
    ],
  ])('%o', async (args, expected) => {
    expect(await callWithin(LIMIT, tool, args)).toEqual(expected);
  });
});

// ════════════════════════════════════════════════════════════
// 每次调用经 process 服务起一个子进程算：超时、撑满内存、被停止、关闭时各自的结局，调用之间不串状态
// ════════════════════════════════════════════════════════════

describe('math_symbolic 在有时限与内存上限的子进程里算', () => {
  const { tool, options } = registered();
  // 有理化 (x+1)^5 要算 20 秒以上，远超时限
  const unfinishable = { operation: 'rationalize', expression: '(x+1)^5' };

  it('算不完的输入交回超时', async () => {
    expect(await callWithin(LIMIT, tool, unfinishable)).toEqual({
      error: '符号计算失败: 计算超时（超过 2 秒），请简化表达式',
    });
  });

  it('被停止时以中止原因失败，不等算完', async () => {
    const controller = new AbortController();
    const reason = new Error('这一轮被停下');
    setTimeout(() => controller.abort(reason), 300);
    await expect(callWithin(LIMIT, tool, unfinishable, { sessionId: 's', signal: controller.signal })).rejects.toBe(
      reason,
    );
  });

  it('调用时已被停止的不再起算，以中止原因失败', async () => {
    const reason = new Error('这一轮被停下');
    await expect(
      callWithin(LIMIT, tool, unfinishable, { sessionId: 's', signal: AbortSignal.abort(reason) }),
    ).rejects.toBe(reason);
  });

  // 子进程的老生代上限 256 MiB：这个矩阵开始算后零点几秒就撑满，远在 2 秒之前
  it('算出的数据撑满子进程的内存上限：子进程中止，交回内存或时间超限，不是开始算后的超时', async () => {
    expect(await callWithin(LIMIT, tool, { operation: 'evaluate', expression: 'ones(15000, 15000)' })).toEqual({
      error: '符号计算失败: 计算占用的内存或时间超过上限，请简化表达式',
    });
  });

  // 一次要几百 MiB 到几 GiB 的数组：子进程撑满上限中止，或先到时限，看机器当时的快慢。数据全在子进程里，宿主的常驻内存不跟着
  // 涨；在宿主里算时一次调用就让它涨上千 MiB，zeros(5e8) 让整个宿主进程中止（V8 报 invalid table size）
  it.each([
    'zeros(5e7)',
    'zeros(1e8)',
    'ones(1e8)',
    'range(1, 1e8)',
    'zeros(5e8)',
  ])('%s：宿主照常，交回超出内存或时限的原因，常驻内存涨不到 64 MiB', async expression => {
    const base = process.memoryUsage().rss;
    let peak = base;
    const sampler = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().rss);
    }, 10);
    try {
      expect(await callWithin(LIMIT, tool, { operation: 'evaluate', expression })).toEqual({
        error: expect.stringMatching(
          /^符号计算失败: (计算占用的内存或时间超过上限|计算超时（超过 2 秒）)，请简化表达式$/,
        ),
      });
    } finally {
      clearInterval(sampler);
    }
    expect((peak - base) / 2 ** 20).toBeLessThan(64);
  });

  it('本插件关闭时 process 服务停掉还在算的子进程，那次调用以关闭的中止原因失败', async () => {
    const closing = registered();
    const pending = callWithin(LIMIT, closing.tool, unfinishable, {
      sessionId: 's',
      signal: new AbortController().signal,
    });
    const reason = new Error('本插件关闭');
    setTimeout(() => closing.close(reason), 300);
    await expect(pending).rejects.toBe(reason);
  });

  // 子进程的环境整份由 env 给（替换宿主的，不叠加）：给空的，宿主环境里的密钥带不过去。开始算后的 2 秒由子进程自己管，
  // process 服务另按 10 秒管整个子进程
  it('子进程拿不到宿主的环境变量，整个子进程有 10 秒的时限', async () => {
    options.length = 0;
    await callWithin(LIMIT, tool, { operation: 'evaluate', expression: '1+2' });
    expect(options.map(({ env, timeout }) => ({ env, timeout }))).toEqual([{ env: {}, timeout: 10_000 }]);
  });

  // 结果经标准输出交回，超过上限的部分不收：40 万个变量的赋值表原样写进结果，有 11 MiB 多
  it('结果超过 10 MiB 时交回错误，不交回截掉一截的结果', async () => {
    const scope = Object.fromEntries(Array.from({ length: 4e5 }, (_, i) => [`v${i}`, 0.12345678901234568]));
    expect(await callWithin(LIMIT, tool, { operation: 'evaluate', expression: '1', scope })).toEqual({
      error: '符号计算失败: 结果超过 10 MiB，请缩小规模',
    });
  });

  it('没有 process 服务时交回要启用它的原因', async () => {
    expect(await callWithin(LIMIT, registered(false).tool, { operation: 'evaluate', expression: '1+2' })).toEqual({
      error: '符号计算失败: 符号计算需要 process 服务，请启用 @aalis/plugin-process-local',
    });
  });

  it('一次调用里定义的单位不带到下一次调用', async () => {
    const defined = await callWithin(LIMIT, tool, {
      operation: 'evaluate',
      expression: 'createUnit("inch", "1 m", {override: true})',
    });
    expect(defined).not.toHaveProperty('error');
    expect(await callWithin(LIMIT, tool, { operation: 'evaluate', expression: '1 inch to cm' })).toEqual({
      expression: '1 inch to cm',
      scope: {},
      value: '2.54 cm',
    });
  });

  // 每个子进程的堆上限 256 MiB、时限 10 秒，模型一轮并行调几次时同时起几个就占几倍：同一时刻至多起一个，后来的按先后排队。
  // 排队的那次在调用里同步排上，不用等
  describe('同一时刻至多一个子进程，后来的按先后排队', () => {
    const timedOut = { error: '符号计算失败: 计算超时（超过 2 秒），请简化表达式' };
    const evaluate = (expression: string) => ({ operation: 'evaluate', expression });

    it('并行的几次调用：子进程一个接一个起，各次照常算出', async () => {
      const { tool, options, children } = registered();
      const results = await Promise.all(['1+2', '2*3', '10-3'].map(e => callWithin(LIMIT, tool, evaluate(e))));
      expect(results.map(({ value }) => value)).toEqual([3, 6, 7]);
      expect(options).toHaveLength(3);
      expect(children.peak).toBe(1);
      // 排队等过的那几次轮到时摘掉自己的监听：不带信号的调用排队时挂在本插件这次激活的信号上
      for (const { signal } of options) expect(getEventListeners(signal!, 'abort')).toEqual([]);
    });

    it('排队中的那次被停止：不起子进程，以中止原因失败；排在后面的照常算出', async () => {
      const { tool, options, children } = registered();
      const first = callWithin(LIMIT, tool, unfinishable);
      const controller = new AbortController();
      const queued = callWithin(LIMIT, tool, evaluate('1+2'), { sessionId: 's', signal: controller.signal });
      const last = callWithin(LIMIT, tool, evaluate('2*3'));
      const reason = new Error('这一轮被停下');
      controller.abort(reason);

      await expect(within(queued, 500)).rejects.toBe(reason);
      expect(await first).toEqual(timedOut);
      expect(await last).toMatchObject({ value: 6 });
      expect(options, '停下的那次没起子进程').toHaveLength(2);
      expect(children.peak).toBe(1);
    });

    it('本插件关闭时排队中的调用都以关闭的中止原因失败，不起子进程', async () => {
      const closing = registered();
      const first = callWithin(LIMIT, closing.tool, unfinishable);
      const queued = [
        callWithin(LIMIT, closing.tool, evaluate('1+2')),
        callWithin(LIMIT, closing.tool, evaluate('2*3'), { sessionId: 's', signal: new AbortController().signal }),
      ];
      await vi.waitFor(() => expect(closing.options).toHaveLength(1));
      const reason = new Error('本插件关闭');
      closing.close(reason);

      await Promise.all([first, ...queued].map(call => expect(within(call, 5_000)).rejects.toBe(reason)));
      expect(closing.options).toHaveLength(1);
      expect(closing.children.running).toBe(0);
    });

    // 已断开的信号不再发出断开的事件：排上了就要等前面的都了结（前面那次最长到 10 秒的时限）才失败
    it('前面一次在算时，调用时已被停止的那次立刻以中止原因失败，不起子进程', async () => {
      const { tool, options } = registered();
      const first = callWithin(LIMIT, tool, unfinishable);
      const reason = new Error('这一轮被停下');
      const stopped = callWithin(LIMIT, tool, evaluate('1+2'), { sessionId: 's', signal: AbortSignal.abort(reason) });

      await expect(within(stopped, 500)).rejects.toBe(reason);
      expect(await first).toEqual(timedOut);
      expect(options).toHaveLength(1);
    });
  });
});
