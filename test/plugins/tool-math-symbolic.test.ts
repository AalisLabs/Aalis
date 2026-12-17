import { describe, expect, it } from 'vitest';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { registerSymbolicTools } from '../../packages/plugin-tool-math/src/tools/symbolic.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { callWithin } from '../fixtures/tool-call.js';

type Tool = Omit<RegisteredTool, 'pluginName'>;

/** 登记 math_symbolic，交回工具与它登记的关闭回调 */
function registered(): { tool: Tool; disposers: (() => unknown)[] } {
  let tool: Tool | undefined;
  const disposers: (() => unknown)[] = [];
  registerSymbolicTools(
    stubBoundTools({
      onRegister: t => {
        tool = t;
      },
    }),
    {
      onDispose: fn => {
        disposers.push(fn);
        return () => {};
      },
    },
  );
  if (!tool) throw new Error('math_symbolic 未登记');
  return { tool, disposers };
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
// 每次调用在新的工作线程里算：超时、被停止、关闭时各自的结局，调用之间不串状态
// ════════════════════════════════════════════════════════════

describe('math_symbolic 在有时限的线程里算', () => {
  const { tool, disposers } = registered();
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

  it('关闭回调终止还在算的线程并等它退出，那次调用交回线程已终止', async () => {
    const pending = callWithin(LIMIT, tool, unfinishable);
    await Promise.all(disposers.map(dispose => dispose()));
    expect(await pending).toEqual({ error: '符号计算失败: 计算线程已终止' });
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
});
