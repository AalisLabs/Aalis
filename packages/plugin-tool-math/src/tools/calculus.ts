import type { BoundTools } from '@aalis/api-tools';
import { compileExpression } from '../lib/expression.js';
import { finite, NonFiniteError, operationHandler, resultJson } from '../lib/numeric.js';

/** 积分分段数上限：与同包 primes_in_range 的范围上限一致，远超 Simpson 法实际所需 */
const MAX_INTEGRAL_N = 1_000_000;
/**
 * 单次调用的求值总时长预算。各算法的循环全程同步、不让出事件循环；单次求值有上界
 * （原式 1000 字符，整数函数的结果限在安全整数以内、循环只有几十步），但乘上积分分段数就可以
 * 长到把整个进程卡住，只封顶 n 拦不住昂贵的表达式。
 */
const TIME_BUDGET_MS = 2000;

// 用二的幂保持两边等距。步长至少跨过相邻浮点数，函数值有界时不随大自变量无限放大采样范围。
function differenceStep(x: number, fx: number, bits: number) {
  const scale = Math.max(1, Math.min(Math.abs(x), Math.sqrt(Math.abs(fx))));
  const minStep = Math.abs(x) * Number.EPSILON * 4;
  return 2 ** Math.ceil(Math.log2(Math.max(minStep, scale * 2 ** -bits)));
}

const operations = ['derivative', 'integral', 'find_root', 'limit_sequence'] as const;
export function registerCalculusTools(tools: BoundTools): void {
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'math_calculus',
        description:
          '数值微积分工具。支持：derivative(数值导数)、integral(数值定积分-Simpson法)、find_root(方程求根-牛顿法/二分法，区间内函数要连续)、limit_sequence(数列极限近似)。表达式中用 x 表示自变量，支持与 math_eval 相同的函数和运算符。',
        parameters: {
          type: 'object',
          properties: {
            operation: {
              type: 'string',
              description: '操作类型',
              enum: operations,
            },
            expression: { type: 'string', description: '表达式（用 x 作为自变量），如 "x^2 + sin(x)"' },
            x: { type: 'number', description: '求导数 / 求根初始猜测点' },
            a: { type: 'number', description: '积分下限 / 二分法左端点' },
            b: { type: 'number', description: '积分上限 / 二分法右端点' },
            n: { type: 'integer', description: '积分分段数 (默认 1000，最大 1000000) / 数列项数 (默认 100)' },
            method: { type: 'string', description: '求根方法：newton(默认) / bisection' },
            order: { type: 'integer', description: '导数阶数 (1 或 2，默认 1)' },
          },
          required: ['operation', 'expression'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    parallel: true,
    handler: operationHandler((op: (typeof operations)[number], args) => {
      const { expression, method = 'newton', order = 1, n: count, x: initial, a: lower, b: upper } = args;
      const expr = expression as string;
      const compiled = compileExpression(expr, ['x']);
      // 每次求值前查一次总时长，超出即抛错，由工具入口转成 error 返回。
      // 积分分段越多，求值次数越多，积分超时时提示减小 n。
      const deadline = Date.now() + TIME_BUDGET_MS;
      const timeoutHint = op === 'integral' ? '请简化表达式或减小 n' : '请简化表达式';
      const evalFn = (x: number): number => {
        if (Date.now() > deadline) {
          throw new Error(`计算超时（超过 ${TIME_BUDGET_MS / 1000} 秒），${timeoutHint}`);
        }
        return compiled(x);
      };

      switch (op) {
        case 'derivative': {
          const xVal = finite(initial);
          if (order !== 1 && order !== 2) return JSON.stringify({ error: '仅支持 1 阶和 2 阶导数' });
          const fx = evalFn(xVal);
          // 采样点可能越出定义域，这一步没有估计值，也不能跨过它比较收敛性。
          const sample = (offset: number) => {
            try {
              return evalFn(xVal + offset);
            } catch (err) {
              if (err instanceof NonFiniteError) return NaN;
              throw err;
            }
          };
          const tolerance = 1e-6;
          let step = differenceStep(xVal, fx, 3);
          let previous = NaN;
          let varying = { derivative: 0, error: Infinity };
          let flatConverged = false;
          // 步长大时差分公式不准，步长小时函数值的舍入误差除以步长后变大，同一个估计值里取相对误差最小的一步。
          // 按无理数比例缩小，避免相邻步长都恰好跨过整数个周期。用实际可表示的间距作分母。
          for (let i = 0; i < 40 && step >= Math.abs(xVal) * Number.EPSILON; i++, step /= Math.sqrt(5)) {
            const h = Math.abs(xVal) + step - Math.abs(xVal);
            const right = sample(h) - fx,
              left = sample(-h) - fx;
            const farRight = sample(2 * h) - fx,
              farLeft = sample(-2 * h) - fx;
            // 采样值全相同可能是下溢或舍入导致的，只在有差别的步长都不收敛时采用。
            let allEqual = right === 0 && left === 0 && farRight === 0 && farLeft === 0;
            // 两侧不一致时中心差分仍可能相消，另比较二阶精度的左右单边差分。
            let derivative: number, gap: number;
            if (order === 1) {
              derivative = (8 * (right - left) - (farRight - farLeft)) / (12 * h);
              gap = Math.abs(4 * (right + left) - (farRight + farLeft)) / (2 * h);
            } else {
              derivative = (right + left) / (h * h);
              const outerRight = sample(3 * h),
                outerLeft = sample(-3 * h);
              allEqual &&= outerRight === fx && outerLeft === fx;
              const outer = outerRight - outerLeft;
              gap = Math.abs(4 * (farRight - farLeft) - 5 * (right - left) - outer) / (h * h);
            }
            const rounding = (2 * Number.EPSILON * (Math.abs(fx) + Math.abs(right) + Math.abs(left))) / h ** order;
            const scale = Math.max(1, Math.abs(derivative));
            const error = (Math.max(gap, Math.abs(derivative - previous)) + rounding) / scale;
            previous = derivative;
            if (allEqual) flatConverged ||= error <= tolerance;
            else {
              // 粗步长可能跨过很窄的变化，细步长收敛到明显不同的值时以细的为准。
              const narrower = error <= tolerance && Math.abs(derivative - varying.derivative) > 1e-3 * scale;
              if (narrower || error < varying.error) varying = { derivative, error };
            }
          }
          const useVarying = varying.error <= tolerance;
          if (!useVarying && !flatConverged)
            throw new Error('导数未收敛，函数在这一点变化太快、不光滑，或函数值太大、算不出差别');
          return resultJson({ expression: expr, x: xVal, derivative: useVarying ? varying.derivative : 0, order });
        }

        case 'integral': {
          const a = finite(lower);
          const b = finite(upper);
          const n = (count as number | undefined) ?? 1000;
          if (a > b) throw new Error('积分区间逆序');
          if (n < 2 || n % 2 !== 0) {
            return JSON.stringify({ error: 'n 必须为 ≥2 的偶数' });
          }
          if (n > MAX_INTEGRAL_N) {
            return JSON.stringify({ error: `积分分段数过大（最大 ${MAX_INTEGRAL_N}）` });
          }
          // Simpson 1/3 法则
          const h = (b - a) / n;
          let sum = evalFn(a) + evalFn(b);
          for (let i = 1; i < n; i++) {
            const xi = a + i * h;
            sum += (i % 2 === 0 ? 2 : 4) * evalFn(xi);
          }
          const result = (h / 3) * sum;
          return resultJson({ expression: expr, a, b, n, integral: result });
        }

        case 'find_root': {
          if (method === 'bisection') {
            const a = finite(lower);
            const b = finite(upper);
            const root = bisection(evalFn, a, b);
            if (root === null) return JSON.stringify({ error: '在给定区间内未找到根（需要 f(a) 和 f(b) 异号）' });
            return resultJson({ expression: expr, method: 'bisection', root, f_root: evalFn(root) });
          }

          // Newton-Raphson
          if (method !== 'newton') throw new Error('无效的求根方法');
          const rootResult = (root: number, iterations: number, f_root: number) =>
            resultJson({ expression: expr, method, root, iterations, f_root });
          let x = finite(initial, 0);
          for (let i = 0; i < 1000; i++) {
            const fx = evalFn(x);
            if (fx === 0) return rootResult(x, i, fx);
            const h = differenceStep(x, fx, 17);
            const dfx = finite((evalFn(x + h) - evalFn(x - h)) / (2 * h));
            if (dfx === 0) {
              return JSON.stringify({ error: '导数为零，牛顿法无法继续。试试 bisection 方法或换一个初始点' });
            }
            // 仅凭函数值小无法判断收敛，缩放后的方程在初值处就可能满足它。
            const step = finite(fx / dfx);
            if (Math.abs(step) < 1e-12 && Math.abs(fx) < 1e-12) return rootResult(x, i, fx);
            x = finite(x - step);
          }
          return JSON.stringify({ error: `牛顿法未收敛（1000 次迭代），当前 x = ${x}` });
        }

        case 'limit_sequence': {
          // 代入递增的大 n（仍以 x 为变量）近似极限
          const steps = (count as number | undefined) ?? 100;
          if (!Number.isSafeInteger(steps) || steps < 1) throw new Error('数列项数必须是正整数');
          const samples = [10, 100, 1000, 10000, 100000].filter(n => n < steps);
          samples.push(steps);
          const values = samples.map(n => ({ n, value: evalFn(n) }));
          // 取最后一个作为近似极限
          const approx = values[values.length - 1].value;
          return resultJson({ expression: expr, approximateLimit: approx, convergence: values });
        }
      }
    }),
  });
}

// 二分法求根
function bisection(f: (x: number) => number, a: number, b: number): number | null {
  if (a > b) throw new Error('求根区间逆序');
  let fa = f(a);
  const fb = f(b);
  if (fa === 0) return a;
  if (fb === 0) return b;
  if (Math.sign(fa) === Math.sign(fb)) return null;
  while (true) {
    const mid = a / 2 + b / 2;
    const fm = f(mid);
    if (fm === 0 || mid === a || mid === b) return mid;
    if (Math.sign(fa) !== Math.sign(fm)) {
      b = mid;
    } else {
      a = mid;
      fa = fm;
    }
  }
}
