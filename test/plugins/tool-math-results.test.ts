import { expect, it } from 'vitest';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { registerBaseConvertTools } from '../../packages/plugin-tool-math/src/tools/base-convert.js';
import { registerCalculusTools } from '../../packages/plugin-tool-math/src/tools/calculus.js';
import { registerConversionTools } from '../../packages/plugin-tool-math/src/tools/conversion.js';
import { registerEquationTools } from '../../packages/plugin-tool-math/src/tools/equation.js';
import { registerEvaluateTools } from '../../packages/plugin-tool-math/src/tools/evaluate.js';
import { registerFinancialTools } from '../../packages/plugin-tool-math/src/tools/financial.js';
import { registerGeometryTools } from '../../packages/plugin-tool-math/src/tools/geometry.js';
import { registerMatrixTools } from '../../packages/plugin-tool-math/src/tools/matrix.js';
import { registerNumberTheoryTools } from '../../packages/plugin-tool-math/src/tools/number-theory.js';
import { registerStatisticsTools } from '../../packages/plugin-tool-math/src/tools/statistics.js';
import { registerSymbolicTools } from '../../packages/plugin-tool-math/src/tools/symbolic.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { callWithin } from '../fixtures/tool-call.js';

const tools = new Map<string, Omit<RegisteredTool, 'pluginName'>>();
const registry = stubBoundTools({ onRegister: tool => tools.set(tool.definition.function.name, tool) });
for (const register of [
  registerConversionTools,
  registerBaseConvertTools,
  registerCalculusTools,
  registerEquationTools,
  registerEvaluateTools,
  registerFinancialTools,
  registerGeometryTools,
  registerMatrixTools,
  registerNumberTheoryTools,
  registerStatisticsTools,
])
  register(registry);
registerSymbolicTools(registry, { onDispose: () => () => {} });
function calculate(tool: string, args: Record<string, unknown>) {
  const spec = tools.get(`math_${tool}`);
  if (!spec) throw new Error(tool);
  return callWithin(3000, spec, args);
}

it.each([
  'base_convert',
  'calculus',
  'equation',
  'financial',
  'geometry',
  'matrix',
  'statistics',
  'number_theory',
])('%s 在分派前拒绝非字符串操作名', async tool => {
  expect((await calculate(tool, { operation: ['add'] })).error).toBe('operation 必须是字符串');
});

it('IEEE 754 的负一', async () => {
  expect(await calculate('base_convert', { operation: 'float_analyze', value: '-1' })).toMatchObject({
    sign: '-',
    isFinite: true,
    isNaN: false,
    exponentBits: '01111111111',
    exponentValue: 0,
    mantissaBits: '0'.repeat(52),
  });
});
it('进制转换拒绝非法尾数', async () => {
  expect(await calculate('base_convert', { operation: 'convert', value: '102', fromBase: 2 })).toHaveProperty('error');
});
it('超出安全整数范围时拒绝进制转换', async () => {
  const out = await calculate('base_convert', { operation: 'convert', value: '9007199254740993', toBase: 16 });
  expect(out).toHaveProperty('error');
});
it('指数末位的零不能删除', async () => {
  const out = await calculate('eval', { expression: '1e-10' });
  expect(Number(out.resultStr)).toBe(out.result);
});
it('数字只能有一个小数点', async () => {
  expect(await calculate('eval', { expression: '1.2.3+4' })).toHaveProperty('error');
});
it('二分法端点逆序不能把中点当根', async () => {
  const out = await calculate('calculus', {
    operation: 'find_root',
    method: 'bisection',
    a: 3,
    b: 0,
    expression: 'x-1',
  });
  expect(out).toHaveProperty('error');
});
it('现金流中的缺失值不应按零处理', async () => {
  expect(await calculate('financial', { operation: 'npv', cashflows: [-1, null, 2], rate: 0 })).toHaveProperty('error');
});
it('数论参数中的空数组不应按零处理', async () => {
  expect(await calculate('number_theory', { operation: 'gcd', numbers: [[], 4] })).toHaveProperty('error');
});
it('长周期贷款用折现率计算月供', async () => {
  const out = await calculate('financial', { operation: 'loan_payment', principal: 100, periods: 100000, rate: 0.12 });
  expect(out.monthlyPayment).toBeCloseTo(1);
});
it('折旧年限按最近的整数计算，拒绝数字字符串', async () => {
  const args = { operation: 'depreciation', assetCost: 12, salvageValue: 2 };
  expect(await calculate('financial', { ...args, usefulLife: 1.5 })).toMatchObject({ annualDepreciation: 5 });
  expect(await calculate('financial', { ...args, usefulLife: '2' })).toHaveProperty('error');
});
it('三角形三边不成立须报错', async () => {
  expect(await calculate('geometry', { operation: 'triangle_area', a: 1, b: 2, c: 4 })).toHaveProperty('error');
});
it('高斯消元不接受缺项的增广矩阵', async () => {
  expect(
    await calculate('equation', {
      operation: 'system_linear',
      coefficients: [
        [1, 0, 1],
        [0, 1],
      ],
    }),
  ).toHaveProperty('error');
});
it('矩阵加法不把字符串拼接成数值结果', async () => {
  expect(await calculate('matrix', { operation: 'add', matrix: [[1]], matrix2: [['2']] })).toHaveProperty('error');
});
it('回归同样要校验第二列', async () => {
  expect(
    await calculate('statistics', { operation: 'linear_regression', data: [1, 2], data2: [1, null] }),
  ).toHaveProperty('error');
});
it('缩放不改变满秩', async () => {
  expect(await calculate('matrix', { operation: 'rank', matrix: [[1e-13]] })).toMatchObject({ rank: 1 });
});
it('三次方程 x^3 - 0.000001 只有一个实根', async () => {
  const out = await calculate('equation', { operation: 'cubic', a: 1, d: -1e-6 });
  expect((out.roots as { imag?: number }[]).filter(r => !r.imag)).toHaveLength(1);
});
it('符号工具求值除零不能成功返回 null', async () => {
  expect(await calculate('symbolic', { operation: 'evaluate', expression: '1/0' })).toHaveProperty('error');
});
it('矩阵乘积按输出元素数限制，允许十万项，拒绝超过十万项的外积', async () => {
  const outer = (cols: number) =>
    calculate('matrix', {
      operation: 'multiply',
      matrix: Array.from({ length: 250 }, () => [2]),
      matrix2: [Array(cols).fill(3)],
    });
  const { result } = await outer(400);
  expect(result).toHaveLength(250);
  expect((result as number[][])[249][399]).toBe(6);
  expect(await outer(401)).toHaveProperty('error');
});
it('同一单位换算不能因中间乘法溢出返回 null', async () => {
  const out = await calculate('unit_convert', { value: 1e308, from: 'km', to: 'km' });
  expect(out.result).toBe(1e308);
});
it('多项式立方展开不能照抄未展开的表达式', async () => {
  const out = await calculate('symbolic', { operation: 'expand', expression: '(x+1)^3' });
  const terms = String(out.expanded).replace(/\s/g, '').split('+').sort();
  expect(terms).toEqual(['1', '3*x', '3*x^2', 'x^3']);
});
it.each([
  ['base_convert', { operation: 'to_all', value: '12A' }],
  ['base_convert', { operation: 'bitwise', value: '12' }],
  ['base_convert', { operation: 'float_analyze', value: '1e-' }],
  ['eval', { expression: '1e+' }],
  ['eval', { expression: 'sqrt(-1)' }],
  ['eval', { expression: '1e308*2' }],
  ['eval', { expression: [1] }],
  ['eval', { expression: '1/(1e308*2)' }],
  ['eval', { expression: '1/(1e308+1e308)' }],
  ['eval', { expression: '1/exp(1000)' }],
  ['eval', { expression: '1/(10^400)' }],
  ['symbolic', { operation: 'derivative', expression: 'x', variable: ['x'] }],
  ['symbolic', { operation: 'expand', expression: '(x+1)^4' }],
  ['calculus', { operation: 'find_root', expression: 'x+1', method: 'bisection', a: -3 }],
  ['calculus', { operation: 'integral', expression: 'x', a: 5, b: 0 }],
  ['number_theory', { operation: 'primes_in_range', start: 5, end: 2 }],
  ['number_theory', { operation: 'gcd', n: 3 }],
  ['financial', { operation: 'simple_interest', principal: 5, periods: 2 }],
  ['financial', { operation: 'compound_interest', principal: 5, periods: 2, rate: '1' }],
  ['geometry', { operation: 'triangle_area', a: 1, b: 1, c: 2 }],
  ['geometry', { operation: 'triangle_area', point1: [1, 1], point2: [2, 2], point3: [3, 3] }],
  ['geometry', { operation: 'distance', point1: [1, null], point2: [2, 2] }],
  ['geometry', { operation: 'circle', radius: 1e300 }],
  ['unit_convert', { from: 'km', to: 'm', value: null }],
  ['equation', { operation: 'linear' }],
  ['equation', { operation: 'system_linear', coefficients: [[1, null]] }],
  ['matrix', { operation: 'identity', size: 2.5 }],
  ['matrix', { operation: 'norm', vector: ['3'] }],
  ['statistics', { operation: 'linear_regression', data: [1, 1], data2: [1, 2] }],
  ['statistics', { operation: 'correlation', data: [1, 2], data2: [1, null] }],
] as const)('%s 拒绝缺项、非法数值或无定义的计算 %o', async (name, args) => {
  expect(await calculate(name, args)).toHaveProperty('error');
});
it('负号的优先级低于乘方', async () =>
  expect(await calculate('eval', { expression: '-2^2' })).toMatchObject({ result: -4 }));
it('二分法保留正弦的端点零值', async () => {
  expect(
    await calculate('calculus', { operation: 'find_root', method: 'bisection', expression: 'sin(x)', a: 0, b: 2 }),
  ).toMatchObject({ root: 0, f_root: 0 });
});
it('微小但非零的主元保留逆矩阵、行列式及方程的解', async () => {
  expect(await calculate('matrix', { operation: 'inverse', matrix: [[1e-13]] })).toMatchObject({ result: [[1e13]] });
  expect(
    await calculate('matrix', {
      operation: 'determinant',
      matrix: [
        [1e-13, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
    }),
  ).toMatchObject({ determinant: 1e-13 });
  expect(await calculate('equation', { operation: 'system_linear', coefficients: [[1e-13, 2e-13]] })).toMatchObject({
    solution: [2],
  });
  expect(await calculate('equation', { operation: 'system_linear', coefficients: [[0, 1e-13]] })).toMatchObject({
    type: expect.stringContaining('无解'),
  });
});
it('统计摘要使用原序求和并按大小插值', async () => {
  expect(await calculate('statistics', { operation: 'summary', data: [9, 2, 3, 4, 1, 4] })).toMatchObject({
    mean: 23 / 6,
    median: 3.5,
    q1: 2.25,
    q3: 4,
    iqr: 1.75,
    mode: [4],
  });
});

it('词法分析直接拒绝溢出的常量，不能用倒数把它变成零', async () => {
  expect(await calculate('eval', { expression: '1/1e400' })).toHaveProperty('error');
});
it.each([
  [-1e100, 0, 'x', 0],
  [-1e100, 1e100, 'x', 0],
  [0, 4, 'x-1', 1],
])('二分法保留右端点和内点根，区间 %s 到 %s', async (a, b, expression, root) => {
  expect(await calculate('calculus', { operation: 'find_root', method: 'bisection', a, b, expression })).toMatchObject({
    root,
    f_root: 0,
  });
});
it('常量列的相关系数和标准分数分别指出无定义原因', async () => {
  const data = [1, 1];
  expect((await calculate('statistics', { operation: 'correlation', data, data2: [2, 3] })).error).toMatch(/常量/);
  expect((await calculate('statistics', { operation: 'zscore', data })).error).toMatch(/常量/);
  expect(await calculate('statistics', { operation: 'summary', data: [1, 2, 3] })).toMatchObject({ skewness: 0 });
});

it.each([
  [
    'financial',
    { operation: 'depreciation', assetCost: 10, salvageValue: 1, usefulLife: 2, method: ['straight_line'] },
  ],
  ['financial', { operation: 'present_value', finalValue: 100, rate: 1, periods: 1100 }],
  ['financial', { operation: 'npv', cashflows: [1, 1, 1], rate: 1e200 }],
  ['financial', { operation: 'loan_payment', principal: 43, periods: 3, rate: -12 }],
  ['geometry', { operation: 'cone', radius: 2, height: 3, slantHeight: -1 }],
  ['geometry', { operation: 'distance', point1: [2], point2: [3] }],
  ['geometry', { operation: 'midpoint', point1: [2], point2: [3] }],
  ['equation', { operation: 'proportion', a: 1, b: 0, c: 2 }],
  ['calculus', { operation: 'limit_sequence', expression: 'x', n: 0 }],
  ['calculus', { operation: 'find_root', expression: 'x', method: 'secant' }],
  ['statistics', { operation: 'correlation', data: [1, 2], data2: [1, 2, 3] }],
  ['base_convert', { operation: 'convert', fromBase: 10.5, value: '10' }],
  ['symbolic', { operation: 'substitute', expression: 'x+1', scope: { x: [2] } }],
] as const)('%s 遇到非法参数或中间溢出须报错 %o', async (name, args) => {
  expect(await calculate(name, args)).toHaveProperty('error');
});
it('大尺度的直线系数不改变点到直线的距离', async () => {
  expect(
    await calculate('geometry', { operation: 'point_to_line_distance', point: [1, 0], line: [1e200, 0, 0] }),
  ).toMatchObject({ distance: 1 });
});
it('计算夹角时向量尺度相差很大也保留方向', async () => {
  expect(
    await calculate('geometry', { operation: 'angle_between_vectors', vector1: [1e200, 0], vector2: [1, 0] }),
  ).toMatchObject({ radians: 0 });
});
it('牛顿法在导数为零的根上直接返回，近似收敛时也交回迭代次数与残差', async () => {
  const solve = (expression: string, x: number) => calculate('calculus', { operation: 'find_root', expression, x });
  expect(await solve('x^2', 0)).toEqual({ expression: 'x^2', method: 'newton', root: 0, iterations: 0, f_root: 0 });
  const result = await solve('x^2-2', 1);
  expect(result).toMatchObject({
    method: 'newton',
    root: expect.closeTo(Math.SQRT2, 12),
    f_root: expect.closeTo(0, 12),
  });
  expect(result.iterations).toBeGreaterThan(0);
});
it('非零导数和微小函数值不能把牛顿法初值当成根', async () => {
  expect((await calculate('calculus', { operation: 'find_root', expression: '1e-16*(x-1)', x: 0 })).root).toBeCloseTo(
    1,
    8,
  );
});

it.each([
  ['financial', { operation: 'compound_interest', principal: 1, rate: 0.1, periods: 1, periodsPerYear: 1.5 }],
  ['financial', { operation: 'npv', rate: null, cashflows: [5] }],
  ['financial', { operation: 'npv', rate: -1, cashflows: [1, 2] }],
  ['equation', { operation: 'system_linear', coefficients: [[1]] }],
  [
    'geometry',
    {
      operation: 'polygon_area',
      points: [
        [1, 2, 3],
        [2, 3, 4],
        [4, 5, 6],
      ],
    },
  ],
  ['geometry', { operation: 'triangle_area', point1: [1, 1, 1], point2: [2, 2, 2], point3: [3, 3, 3] }],
  ['geometry', { operation: 'triangle_area', point1: [0, 0], point2: [1, 0, 0], point3: [0, 1] }],
  ['geometry', { operation: 'angle_between_vectors', vector1: [1], vector2: [0] }],
  ['base_convert', { operation: 'convert', value: '12.5' }],
  ['base_convert', { operation: 'float_analyze', value: ' ' }],
  ['base_convert', { operation: 'convert', value: 12 }],
  ['symbolic', { operation: 'derivative', expression: 'x', variable: 'x', order: 1.5 }],
] as const)('%s 校验参数形状和计算定义域 %o', async (name, args) => {
  expect(await calculate(name, args)).toHaveProperty('error');
});
it('只有一项时摘要保留总体方差，省略没有定义的样本统计量', async () => {
  expect((await calculate('statistics', { operation: 'variance', data: [5] })).error).toMatch(/样本/);
  const out = await calculate('statistics', { operation: 'summary', data: [5] });
  expect(out).toMatchObject({ variance: 0, mean: 5 });
  expect(out).not.toHaveProperty('sampleVariance');
  expect(out).not.toHaveProperty('skewness');
});
it('二分法处理非精确根，拒绝无根和不连续的区间', async () => {
  const solve = (expression: string) =>
    calculate('calculus', { operation: 'find_root', method: 'bisection', a: 0, b: 2, expression });
  expect((await solve('x^2-2')).root).toBeCloseTo(Math.SQRT2, 12);
  expect(await solve('x^2+1')).toHaveProperty('error');
  expect(await solve('1/(x-1)')).toHaveProperty('error');
});

it('三边和顶点都能确定直角三角形的面积', async () => {
  for (const args of [
    { a: 3, b: 4, c: 5 },
    { point1: [0, 0], point2: [3, 0], point3: [0, 4] },
    { point1: [0, 0, 0], point2: [3, 0, 0], point3: [0, 0, 4] },
  ])
    expect(await calculate('geometry', { operation: 'triangle_area', ...args })).toMatchObject({ area: 6 });
});

it('直线系数缩小后交点不变', async () => {
  expect(
    await calculate('geometry', { operation: 'line_intersection', line1: [1e-18, 0, -2e-18], line2: [0, 1, -3] }),
  ).toEqual({ intersection: [2, 3] });
});

it('线性关系的相关系数、斜率和截距分别按定义交回', async () => {
  const args = { data: [1, 2, 3], data2: [3, 1, -1] };
  expect((await calculate('statistics', { operation: 'correlation', ...args })).correlation).toBeCloseTo(-1);
  expect(await calculate('statistics', { operation: 'linear_regression', ...args })).toMatchObject({
    slope: -2,
    intercept: 5,
    rSquared: expect.closeTo(1),
  });
});

it.each([
  { operation: 'zscore', data: [1e200, -1e200] },
  { operation: 'correlation', data: [1e200, -1e200], data2: [1, -1] },
  { operation: 'linear_regression', data: [1, -1], data2: [1e200, -1e200] },
])('离差平方和溢出时不能把统计量当零交回 %o', async args => {
  expect(await calculate('statistics', args)).toHaveProperty('error');
});
