import { describe, expect, it, vi } from 'vitest';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { registerCalculusTools } from '../../packages/plugin-tool-math/src/tools/calculus.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { toolContext } from '../fixtures/tool-call.js';

// ════════════════════════════════════════════════════════════
// math_calculus 与 math_eval 共用 lib/expression.ts 的求值器：
// 支持的函数与常量相同，1000 字符上限按原式计（变量经变量表代入，不做字符串替换）。
// ════════════════════════════════════════════════════════════

async function calculus(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  let tool: Omit<RegisteredTool, 'pluginName'> | undefined;
  registerCalculusTools(
    stubBoundTools({
      onRegister: t => {
        tool = t;
      },
    }),
  );
  if (!tool) throw new Error('math_calculus 未注册');
  const out = await tool.handler(args, toolContext({ sessionId: 's', selection: undefined }));
  return JSON.parse(out as string);
}

it.each([
  [1, [1]],
  [100, [10, 100]],
  [101, [10, 100, 101]],
  [200000, [10, 100, 1000, 10000, 100000, 200000]],
] as const)('数列取到第 %i 项时依次采样，末项只取一次并作为近似极限', async (n, samples) => {
  const out = await calculus({ operation: 'limit_sequence', expression: '1/x', n });
  expect(out.convergence).toEqual(samples.map(x => ({ n: x, value: 1 / x })));
  expect(out.approximateLimit).toBe(1 / n);
});

describe('math_calculus 表达式求值', () => {
  it('支持 math_eval 的全部函数与常量（阶乘、可变参数、角度换算、gcd、TAU）', async () => {
    const d = await calculus({ operation: 'derivative', expression: 'factorial(3) * x + gcd(12, 18)', x: 1 });
    expect(d.derivative).toBeCloseTo(6, 5);

    const i = await calculus({ operation: 'integral', expression: 'sum(x, 1)', a: 0, b: 1 });
    expect(i.integral).toBeCloseTo(1.5, 10);

    const deg = await calculus({ operation: 'derivative', expression: 'deg(x)', x: 0 });
    expect(deg.derivative).toBeCloseTo(180 / Math.PI, 5);

    const root = await calculus({ operation: 'find_root', expression: 'x - TAU', x: 1 });
    expect(root.root).toBeCloseTo(2 * Math.PI, 10);
  });

  it('变量只绑定独立标识符 x，exp / max 等函数名不受影响', async () => {
    const d = await calculus({ operation: 'derivative', expression: 'exp(x) + max(x, 0)', x: 1 });
    expect(d.derivative).toBeCloseTo(Math.E + 1, 5);
  });

  it('1000 字符上限按原式计：x 出现 499 次、代入后远超 1000 字符的原式照常求值', async () => {
    const expr = Array.from({ length: 499 }, () => 'x').join('+');
    expect(expr.length).toBeLessThanOrEqual(1000);
    const d = await calculus({ operation: 'derivative', expression: expr, x: 0.123456789 });
    expect(d.derivative).toBeCloseTo(499, 3);
  });

  it('超过 1000 字符的原式与空表达式被拒', async () => {
    const tooLong = await calculus({ operation: 'integral', expression: `x${'+1'.repeat(500)}`, a: 0, b: 1 });
    expect(tooLong.error).toMatch(/表达式过长/);

    const empty = await calculus({ operation: 'integral', expression: '  ', a: 0, b: 1 });
    expect(empty.error).toBe('表达式为空');
  });
});

// ════════════════════════════════════════════════════════════
// 求值循环全程同步、不让出事件循环：积分分段数封顶，单次调用另有 2 秒总时长预算。
// 只封顶 n 不够——整数函数的结果限在安全整数以内，单次求值只要几十微秒，乘上上限以内的分段数仍能卡住进程数十秒。
// ════════════════════════════════════════════════════════════
describe('math_calculus 计算量上界', () => {
  /** 1000 字符以内塞满 comb(56,28)（循环步数最多的组合数之一，结果不超过安全整数）：单次求值约几十微秒 */
  function expensiveExpression(): string {
    const unit = 'comb(56,28)+';
    let expr = '';
    while (expr.length + unit.length + 1 <= 1000) expr += unit;
    return `${expr}x`;
  }

  it('积分分段数超过上限：立即返回错误，不进循环', async () => {
    const started = Date.now();
    const out = await calculus({ operation: 'integral', expression: 'x', a: 0, b: 1, n: 2e10 });
    expect(out.error).toMatch(/积分分段数过大（最大 1000000）/);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('昂贵表达式 + 分段数取到上限的积分：约 2 秒后返回超时错误', async () => {
    const started = Date.now();
    const out = await calculus({ operation: 'integral', expression: expensiveExpression(), a: 0, b: 1, n: 1_000_000 });
    const elapsed = Date.now() - started;
    expect(out.error).toBe('计算超时（超过 2 秒），请简化表达式或减小 n');
    expect(elapsed).toBeGreaterThanOrEqual(2000);
    expect(elapsed).toBeLessThan(4000);
  });

  // 用假时钟让求根的第一次求值就超过时长预算。
  it('求根过了时长预算：超时提示不提 n', async () => {
    let now = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += 2001));
    try {
      const out = await calculus({ operation: 'find_root', expression: 'x - 1' });
      expect(out.error).toBe('计算超时（超过 2 秒），请简化表达式');
    } finally {
      clock.mockRestore();
    }
  });
});
