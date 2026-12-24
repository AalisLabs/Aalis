import type { BoundTools } from '@aalis/api-tools';
import { assertMatrix, finite, operationHandler, pivotIndex, resultJson } from '../lib/numeric.js';

const operations = ['linear', 'quadratic', 'cubic', 'system_linear', 'proportion'] as const;
export function registerEquationTools(tools: BoundTools): void {
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'math_equation',
        description:
          '方程求解工具。支持：linear(一元一次 ax+b=0)、quadratic(一元二次 ax²+bx+c=0)、cubic(一元三次)、system_linear(线性方程组-高斯消元)、proportion(比例 a:b=c:x)',
        parameters: {
          type: 'object',
          properties: {
            operation: {
              type: 'string',
              description: '操作类型',
              enum: operations,
            },
            // 多项式系数
            a: { type: 'number', description: '系数 a' },
            b: { type: 'number', description: '系数 b' },
            c: { type: 'number', description: '系数 c' },
            d: { type: 'number', description: '系数 d（三次方程）' },
            // 线性方程组
            coefficients: {
              type: 'array',
              items: { type: 'array', items: { type: 'number' } },
              description: '线性方程组增广矩阵 [[a1,b1,...,r1], [a2,b2,...,r2], ...]，最后一列为等号右侧值',
            },
          },
          required: ['operation'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    parallel: true,
    handler: operationHandler((op: (typeof operations)[number], args) => {
      const { a: rawA, b: rawB, c: rawC, d: rawD, coefficients } = args;
      switch (op) {
        case 'linear': {
          const a = finite(rawA),
            b = finite(rawB);
          if (a === 0) {
            return resultJson(
              b === 0
                ? { equation: '0 = 0', solutions: 'infinite', hint: '恒成立' }
                : { equation: `${b} = 0`, solutions: 'none', hint: '无解' },
            );
          }
          const x = -b / a;
          return resultJson({ equation: `${a}x + ${b} = 0`, x });
        }

        case 'quadratic': {
          const a = finite(rawA),
            b = finite(rawB),
            c = finite(rawC);
          if (a === 0) {
            // 退化为一次
            if (b === 0) return JSON.stringify({ error: '不是方程（a=0, b=0）' });
            return resultJson({ equation: `${b}x + ${c} = 0`, x: -c / b });
          }
          const {
            roots: [first, second],
            discriminant,
          } = solveQuadratic(a, b, c);
          const equation = `${a}x² + ${b}x + ${c} = 0`;
          if (discriminant === 0) return resultJson({ equation, discriminant, x: first.real, type: '两个相等实根' });
          if (discriminant > 0)
            return resultJson({ equation, discriminant, x1: first.real, x2: second.real, type: '两个不等实根' });
          return resultJson({
            equation,
            discriminant,
            x1: `${first.real} + ${first.imag}i`,
            x2: `${first.real} - ${first.imag}i`,
            type: '两个共轭复根',
          });
        }

        case 'cubic': {
          const a = finite(rawA),
            b = finite(rawB, 0);
          const c = finite(rawC, 0),
            d = finite(rawD);
          if (a === 0) return JSON.stringify({ error: '三次项系数 a 不能为 0' });
          const roots = solveCubic(a, b, c, d);
          return resultJson({
            equation: `${a}x³ + ${b}x² + ${c}x + ${d} = 0`,
            roots,
          });
        }

        case 'system_linear': {
          const aug = coefficients as number[][] | undefined;
          assertMatrix(aug);
          if (aug[0].length < 2) throw new Error('增广矩阵至少需要两列');
          const result = solveLinearSystem(aug);
          return resultJson(result);
        }

        case 'proportion': {
          const a = finite(rawA),
            b = finite(rawB),
            c = finite(rawC);
          if (a === 0 || b === 0 || c === 0) throw new Error('比例式各项不能为零');
          const x = (b * c) / a;
          return resultJson({ proportion: `${a}:${b} = ${c}:${x}`, x });
        }
      }
    }),
  });
}

interface Root {
  real: number;
  imag?: number;
}

function solveQuadratic(a: number, b: number, c: number) {
  const discriminant = finite(b * b - 4 * a * c);
  let roots: Root[];
  if (discriminant > 0) {
    // 同号相加避免相消，另一根由两根之积求出。
    const negative = b < 0;
    const q = -0.5 * (b + (negative ? -1 : 1) * Math.sqrt(discriminant));
    const large = { real: q / a },
      small = { real: c / q };
    roots = negative ? [large, small] : [small, large];
  } else {
    const real = finite(-b / (2 * a));
    if (discriminant === 0) roots = [{ real }, { real }];
    else {
      const imag = finite(Math.sqrt(-discriminant) / (2 * Math.abs(a)));
      roots = [
        { real, imag },
        { real, imag: -imag },
      ];
    }
  }
  return { roots, discriminant };
}

function solveCubic(a: number, b: number, c: number, d: number): Root[] {
  if (d === 0) return [{ real: 0 }, ...solveQuadratic(a, b, c).roots];
  const p1 = b / a,
    p2 = c / a,
    p3 = d / a;
  // 令 y=3t+p1，得到 y³+3Qy-2R=0。最后再除以 3，避免重根处提前舍入。
  const Q = 3 * p2 - p1 * p1;
  const R = (9 * p1 * p2 - 27 * p3 - 2 * p1 * p1 * p1) / 2;
  const D = Q * Q * Q + R * R;
  const larger = (x: number, y: number) => (Math.abs(x) > Math.abs(y) ? x : y);
  let t: number;
  if (D > 0) {
    const s = Math.cbrt(R + (R < 0 ? -Math.sqrt(D) : Math.sqrt(D)));
    t = (s - Q / s - p1) / 3;
  } else if (D === 0) {
    const s = Math.cbrt(R);
    t = larger((2 * s - p1) / 3, (-s - p1) / 3);
  } else {
    // 三个实根只需比较最左与最右两个。
    const theta = Math.acos(R / Math.sqrt(-Q * Q * Q));
    const radius = 2 * Math.sqrt(-Q);
    const right = (radius * Math.cos(theta / 3) - p1) / 3;
    const left = (radius * Math.cos((theta + 2 * Math.PI) / 3) - p1) / 3;
    t = larger(left, right);
  }
  // 用原多项式作牛顿修正，避免从近似大根相减得到两个小根。
  const value = (x: number) => ((x + p1) * x + p2) * x + p3;
  for (let i = 0; i < 3; i++) {
    const slope = (3 * t + 2 * p1) * t + p2;
    const residual = value(t);
    const next = slope === 0 ? t : t - residual / slope;
    if (Math.abs(value(next)) >= Math.abs(residual)) break;
    t = next;
  }
  // 除以 (x-t)。大根从常数项反推，小根从最高次项顺推，再由三根之积还原。
  let linear: number, constant: number;
  if (Math.abs(t) >= Math.sqrt(Math.abs(p2))) {
    constant = -d / t;
    linear = (constant - c) / t;
  } else {
    linear = b + a * t;
    constant = c + linear * t;
    t = -d / constant;
  }
  return [{ real: t }, ...solveQuadratic(a, finite(linear), finite(constant)).roots];
}

// ===== 高斯消元法解线性方程组 =====
function solveLinearSystem(augmented: number[][]): { solution?: number[]; type: string; variables?: string[] } {
  const m = augmented.length;
  const n = augmented[0].length - 1; // 变量数
  const a = augmented.map(row => [...row]);

  // 前向消元
  let pivotRow = 0;
  /** 各主元行解出的变量 */
  const solved: number[] = [];
  for (let col = 0; col < n && pivotRow < m; col++) {
    const maxRow = pivotIndex(a, augmented, pivotRow, col);
    if (maxRow < 0) continue;
    [a[pivotRow], a[maxRow]] = [a[maxRow], a[pivotRow]];

    // 消元
    for (let row = 0; row < m; row++) {
      if (row === pivotRow) continue;
      const factor = a[row][col] / a[pivotRow][col];
      for (let j = col; j <= n; j++) {
        a[row][j] -= factor * a[pivotRow][j];
      }
    }
    solved.push(col);
    pivotRow++;
  }

  const rank = pivotRow;
  const solution: number[] = Array(n).fill(0);
  for (let row = 0; row < rank; row++) solution[solved[row]] = finite(a[row][n] / a[row][solved[row]]);

  // 有多出来的方程时，把解代回原方程核对（自由变量取 0）。消元的误差随解的大小放大，不能只按矩阵的量级判消元剩下的常数。
  const largest = Math.max(...solution.map(Math.abs));
  for (const row of rank < m ? augmented : []) {
    const residual = row.reduce((left, v, j) => (j < n ? left + v * solution[j] : left - v), 0);
    const size = Math.max(...row.slice(0, n).map(Math.abs)) * largest + Math.abs(row[n]);
    if (Math.abs(finite(residual)) > 1e-13 * size) return { type: '无解（矛盾方程）' };
  }

  if (rank < n) {
    return { type: `无穷多解（秩=${rank}，变量数=${n}，自由变量=${n - rank}个）` };
  }

  return { type: '唯一解', solution, variables: solution.map((_, i) => `x${i + 1}`) };
}
