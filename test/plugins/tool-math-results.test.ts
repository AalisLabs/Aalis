import { expect, it } from 'vitest';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { LocalProcessService } from '../../packages/plugin-process-local/src/index.js';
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
// 符号计算经本机的 process 服务起子进程算
registerSymbolicTools(registry, new AbortController(), { present: true, use: new LocalProcessService({} as never) });
function calculate(tool: string, args: Record<string, unknown>) {
  const spec = tools.get(`math_${tool}`);
  if (!spec) throw new Error(tool);
  return callWithin(3000, spec, args);
}

it.each([
  ['base_convert', ['fromBase', 'toBase']],
  ['calculus', ['order', 'n']],
  ['financial', ['periodsPerYear']],
  ['matrix', ['size']],
  ['symbolic', ['order']],
] as const)('%s 的整数参数由执行器核对', (tool, keys) => {
  const { properties } = tools.get(`math_${tool}`)!.definition.function.parameters;
  for (const key of keys) expect(properties[key]).toMatchObject({ type: 'integer' });
});
it.each([
  ['matrix', 'matrix'],
  ['matrix', 'matrix2'],
  ['equation', 'coefficients'],
  ['geometry', 'points'],
])('%s 的 %s 声明每一行的元素为数值', (tool, key) => {
  expect(tools.get(`math_${tool}`)!.definition.function.parameters.properties[key]).toMatchObject({
    type: 'array',
    items: { type: 'array', items: { type: 'number' } },
  });
});

it('IEEE 754 的负一', async () => {
  expect(await calculate('base_convert', { operation: 'float_analyze', value: '-1' })).toMatchObject({
    sign: '-',
    exponentBits: '01111111111',
    exponentValue: 0,
    mantissaBits: '0'.repeat(52),
  });
});
it('原型上的名字（toString、constructor 等）不算表里的常量、函数、单位与代入的变量', async () => {
  for (const name of ['toString', 'constructor', '__proto__']) {
    expect((await calculate('eval', { expression: name })).error).toBe(`未知标识符：'${name}'`);
    expect((await calculate('eval', { expression: `${name}(1)` })).error).toBe(`未知函数：'${name}'`);
  }
  for (const unit of ['toString', 'constructor']) {
    expect((await calculate('unit_convert', { value: 1, from: unit, to: 'm' })).error).toBe(`未知单位：${unit}`);
    expect((await calculate('unit_convert', { value: 1, from: 'm', to: unit })).error).toBe(`未知单位：${unit}`);
  }
  const substituted = await calculate('symbolic', {
    operation: 'substitute',
    expression: 'toString + x',
    scope: { x: '2' },
  });
  expect(substituted.error).toBeUndefined();
  expect(substituted.substituted).toContain('toString');
});
it.each([{ fromBase: 1 }, { toBase: 37 }])('进制超出范围时说明上下界 %o', async args => {
  expect((await calculate('base_convert', { operation: 'convert', value: '1', ...args })).error).toMatch(/2-36/);
});
it('回归与比例式返回算出的数值', async () => {
  expect(await calculate('statistics', { operation: 'linear_regression', data: [1, 3], data2: [5, 9] })).toMatchObject({
    slope: 2,
    intercept: 3,
  });
  expect(await calculate('equation', { operation: 'proportion', a: 2, b: 3, c: 4 })).toMatchObject({ x: 6 });
});
it('内部收益率的迭代保持折现因子为正', async () => {
  const out = await calculate('financial', { operation: 'irr', cashflows: [-100, 45, 5] });
  expect(out.irr).toBeCloseTo((45 + Math.sqrt(4025)) / 200 - 1, 10);
});
it('牛顿步恰好落在负一时仍能求出内部收益率', async () => {
  const out = await calculate('financial', { operation: 'irr', cashflows: [-20, 11] });
  expect(out.irr).toBeCloseTo(-0.45, 10);
});
it('内部收益率与负一的距离小到无法表示时不返回伪根', async () => {
  expect(await calculate('financial', { operation: 'irr', cashflows: [-1e20, 1] })).toHaveProperty('error');
});
it('金融计算按操作选用本金与终值，月数取最近的整数', async () => {
  const run = (operation: string) =>
    calculate('financial', {
      operation,
      principal: 10,
      initialInvestment: 4,
      finalValue: 20,
      rate: 0,
      periods: 1.5,
    });
  expect(await run('present_value')).toMatchObject({ futureValue: 20 });
  expect(await run('roi')).toMatchObject({ initialInvestment: 4 });
  expect(await run('cagr')).toMatchObject({ beginValue: 10 });
  expect(await run('loan_payment')).toMatchObject({ monthlyPayment: 5 });
  expect(await run('loan_payment_principal')).toMatchObject({ firstMonthPayment: 5 });
});
it('双操作数位运算缺第二个数时按无效整数处理', async () => {
  const args = { operation: 'bitwise', bitwiseOp: 'AND', fromBase: 36, value: '12' };
  expect((await calculate('base_convert', args)).error).toMatch(/无效整数/);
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
it('长周期贷款用折现率计算月供', async () => {
  const out = await calculate('financial', { operation: 'loan_payment', principal: 100, periods: 100000, rate: 0.12 });
  expect(out.monthlyPayment).toBeCloseTo(1);
});
it('折旧年限按最近的整数计算', async () => {
  const args = { operation: 'depreciation', assetCost: 12, salvageValue: 2 };
  expect(await calculate('financial', { ...args, usefulLife: 1.5 })).toMatchObject({ annualDepreciation: 5 });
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
it('矩阵加法拒绝非有限元素', async () => {
  expect(await calculate('matrix', { operation: 'add', matrix: [[1]], matrix2: [[Number.NaN]] })).toHaveProperty(
    'error',
  );
});
it('回归同样要校验第二列', async () => {
  expect(
    await calculate('statistics', { operation: 'linear_regression', data: [1, 2], data2: [1, Number.NaN] }),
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
  ['base_convert', { operation: 'bitwise', value: '12', value2: '2' }],
  ['financial', { operation: 'compound_interest', principal: 1, rate: 0, periods: 1, periodsPerYear: 0 }],
  ['financial', { operation: 'npv', rate: 0, cashflows: [] }],
  ['financial', { operation: 'irr', cashflows: [1] }],
  ['matrix', { operation: 'identity', size: 0 }],
  ['matrix', { operation: 'identity', size: 101 }],
  ['matrix', { operation: 'norm', vector: [] }],
  ['matrix', { operation: 'rank', matrix: [] }],
  ['matrix', { operation: 'rank', matrix: [[1, Number.NaN]] }],
  ['symbolic', { operation: 'derivative', expression: 'x', variable: 'x', order: 0 }],
  ['symbolic', { operation: 'derivative', expression: 'x', variable: 'x', order: 11 }],
  ['base_convert', { operation: 'float_analyze', value: '1e-' }],
  ['eval', { expression: '1e+' }],
  ['eval', { expression: 'sqrt(-1)' }],
  ['eval', { expression: '1e308*2' }],
  ['eval', { expression: '1/(1e308*2)' }],
  ['eval', { expression: '1/(1e308+1e308)' }],
  ['eval', { expression: '1/exp(1000)' }],
  ['eval', { expression: '1/(10^400)' }],
  ['symbolic', { operation: 'expand', expression: '(x+1)^4' }],
  ['calculus', { operation: 'find_root', expression: 'x+1', method: 'bisection', a: -3 }],
  ['calculus', { operation: 'integral', expression: 'x', a: 5, b: 0 }],
  ['number_theory', { operation: 'primes_in_range', start: 5, end: 2 }],
  ['number_theory', { operation: 'gcd', n: 3 }],
  ['financial', { operation: 'simple_interest', principal: 5, periods: 2 }],
  ['geometry', { operation: 'triangle_area', a: 1, b: 1, c: 2 }],
  ['geometry', { operation: 'triangle_area', point1: [1, 1], point2: [2, 2], point3: [3, 3] }],
  ['geometry', { operation: 'circle', radius: 1e300 }],
  ['geometry', { operation: 'circle', radius: 0 }],
  ['geometry', { operation: 'sphere', radius: 0 }],
  ['geometry', { operation: 'cylinder', radius: 0, height: 1 }],
  ['geometry', { operation: 'cylinder', radius: 1, height: 0 }],
  ['geometry', { operation: 'cone', radius: 0, height: 1 }],
  ['geometry', { operation: 'cone', radius: 1, height: 0 }],
  ['equation', { operation: 'linear' }],
  ['statistics', { operation: 'linear_regression', data: [1, 1], data2: [1, 2] }],
  ['statistics', { operation: 'correlation', data: [1, 2], data2: [1, Number.NaN] }],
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
    mean: expect.closeTo(23 / 6, 15),
    sum: 23,
    median: 3.5,
    q1: 2.25,
    q3: 4,
    iqr: 1.75,
    mode: [4],
  });
});
it.each([
  [[0.1, 0.2, 0.3]],
  [[1e16, 1, -1e16, 3]],
  [[1e17, 0.5, 0.25]],
  [[1700000000001, 1700000000002, 1700000000004]],
])('mean 与 summary、describe 对同一组数据给出相同的均值 %j', async data => {
  const { mean } = await calculate('statistics', { operation: 'summary', data });
  expect(await calculate('statistics', { operation: 'describe', data })).toMatchObject({ mean });
  expect(await calculate('statistics', { operation: 'mean', data })).toEqual({ mean });
});

it('词法分析直接拒绝溢出的常量，不能用倒数把它变成零', async () => {
  expect(await calculate('eval', { expression: '1/1e400' })).toHaveProperty('error');
});
it.each([
  [-1e100, 0, 'x', 0],
  [-1e100, 1e100, 'x', 0],
  [0, 4, 'x-1', 1],
  [0, 1, 'x-1e-18', 1e-18],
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
  ['financial', { operation: 'depreciation', assetCost: 10, salvageValue: 1, usefulLife: 2, method: 'unknown' }],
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

it('成比例的十进制系数有舍入误差时仍判为平行线', async () => {
  const out = await calculate('geometry', {
    operation: 'line_intersection',
    line1: [0.1, 0.3, 1],
    line2: [0.3, 0.9, 2],
  });
  expect(out.error).toMatch(/平行/);
});
it('直线系数缩小或两条直线交换顺序后交点不变', async () => {
  const x = [1e-18, 0, -2e-18];
  const y = [0, 1, -3];
  for (const [line1, line2] of [
    [x, y],
    [y, x],
  ])
    expect(await calculate('geometry', { operation: 'line_intersection', line1, line2 })).toEqual({
      intersection: [2, 3],
    });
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

it('两行成比例的整数矩阵秩为 1', async () => {
  expect(
    await calculate('matrix', {
      operation: 'rank',
      matrix: [
        [1, 1],
        [49, 49],
      ],
    }),
  ).toEqual({ rank: 1 });
});
it.each([
  [
    '常数项小',
    [
      [8, -5, -4],
      [-10, 6, 4],
      [2, 0, 4],
    ],
    [2, 4],
  ],
  [
    '解很大而常数项很小',
    [
      [3, -1, 0],
      [7, -2, 1000],
      [-9, 4, 3000],
    ],
    [1000, 3000],
  ],
  [
    '解很大而系数与常数项都小',
    [
      [-5, 6, -4],
      [6, -4, 2614696],
      [4, -2, 2287858],
    ],
    [980510, 817091],
  ],
  [
    '各行量级相差很大',
    [
      [1e6, 1e6, 3e6],
      [1, -1, -1],
      [1e-6, 2e-6, 5e-6],
    ],
    [1, 2],
  ],
])('方程多于未知数且相容时给出唯一解：%s', async (_label, coefficients, solution) => {
  const result = await calculate('equation', { operation: 'system_linear', coefficients });
  expect(result).toMatchObject({ type: '唯一解', solution: solution.map(x => expect.closeTo(x, 8)) });
});
it('方程与未知数一样多时不拿残差判无解，各行量级相差很大也给唯一解', async () => {
  const coefficients = [
    [-0.005, 0.008, -0.007, -0.008, 0.001],
    [-400, 0, -900, 600, 500],
    [-9000, 7000, 3000, -7000, 8000],
    [-800, 300, -800, -600, -100],
  ];
  const result = await calculate('equation', { operation: 'system_linear', coefficients });
  expect(result).toMatchObject({
    type: '唯一解',
    solution: [-0.6729264476, 1.1335419927, 0.4397496088, 1.0443401148].map(x => expect.closeTo(x, 9)),
  });
});
it('方程多于未知数，其中一个差百万分之一也算无解', async () => {
  const coefficients = [
    [3, -1, 0],
    [7, -2, 1000],
    [-9, 4, 3000.003],
  ];
  expect(await calculate('equation', { operation: 'system_linear', coefficients })).toMatchObject({
    type: expect.stringContaining('无解'),
  });
});
it('主元不在对角线上时自由变量取零核对，仍判无穷多解', async () => {
  const coefficients = [
    [0, 1, 1, 2],
    [0, 2, 3, 5],
    [0, 3, 4, 7],
  ];
  expect((await calculate('equation', { operation: 'system_linear', coefficients })).type).toContain('秩=2');
});
it('算现值要给期末金额，每期付款不当成它', async () => {
  const args = { operation: 'present_value', payment: 100, periods: 3, rate: 0 };
  expect(await calculate('financial', args)).toHaveProperty('error');
});
it('重复的方程不能给出唯一解', async () => {
  const result = await calculate('equation', {
    operation: 'system_linear',
    coefficients: [
      [1, 1, 1],
      [49, 49, 49],
    ],
  });
  expect(result.type).toContain('无穷多解');
});
it('奇异矩阵不能返回逆矩阵', async () => {
  expect(
    await calculate('matrix', {
      operation: 'inverse',
      matrix: [
        [49, 1],
        [98, 2],
      ],
    }),
  ).toMatchObject({ error: expect.stringContaining('不可逆') });
});
it('二次方程的小根也要满足原方程', async () => {
  const { x1, x2 } = await calculate('equation', { operation: 'quadratic', a: 1, b: 1e16, c: 1 });
  expect(x2).toBe(-1e16);
  const x = Number(x1);
  expect(x * x + 1e16 * x + 1).toBeCloseTo(0);
});
it('恒等函数在大数处一阶导数是 1', async () => {
  expect((await calculate('calculus', { operation: 'derivative', expression: 'x', x: 1e12 })).derivative).toBeCloseTo(
    1,
  );
});
it('取余不应因加一次大除数而把 2 变成 1', async () => {
  expect((await calculate('eval', { expression: 'mod(2,9007199254740991)' })).result).toBe(2);
});
it.each([
  ['OR', '4294967296', '0'],
  ['NOT', '-2147483649', '0'],
  ['AND', '1', '4294967296'],
  ['XOR', '1', '-2147483649'],
  ['SHL', '1', '32'],
  ['SHR', '1', '-1'],
])('位运算 %s 拒绝超出位宽的操作数或移位数 %s %s', async (bitwiseOp, value, value2) => {
  expect(await calculate('base_convert', { operation: 'bitwise', bitwiseOp, value, value2 })).toHaveProperty('error');
});
it('位运算接受有符号与无符号的 32 位边界和最大移位数', async () => {
  const op = { operation: 'bitwise' };
  expect(
    await calculate('base_convert', { ...op, bitwiseOp: 'AND', value: '4294967295', value2: '-2147483648' }),
  ).toMatchObject({ result: -2147483648 });
  expect(await calculate('base_convert', { ...op, bitwiseOp: 'SHL', value: '1', value2: '31' })).toMatchObject({
    result: -2147483648,
  });
  expect(await calculate('base_convert', { ...op, bitwiseOp: 'SHR', value: '1', value2: '0' })).toMatchObject({
    result: 1,
  });
});
it('大样本的唯一众数可求', async () => {
  const data = Array.from({ length: 160000 }, (_, i) => i);
  data.push(1, 160000);
  expect(await calculate('statistics', { operation: 'mode', data })).toEqual({ mode: [1] });
});
it('大向量的无穷范数可求', async () => {
  expect(await calculate('matrix', { operation: 'norm', vector: new Array(160000).fill(1) })).toMatchObject({
    linf_norm: 1,
  });
});
it('大向量的直角可求', async () => {
  const a = new Array(160000).fill(0),
    b = a.slice();
  a[0] = 1;
  b[1] = 1;
  expect(await calculate('geometry', { operation: 'angle_between_vectors', vector1: a, vector2: b })).toMatchObject({
    degrees: 90,
  });
});
it('直圆锥斜高不能比垂直高度还短', async () => {
  expect(await calculate('geometry', { operation: 'cone', radius: 3, height: 4, slantHeight: 1 })).toHaveProperty(
    'error',
  );
});
it('平移不改变单位正方形面积', async () => {
  const n = 100000000;
  const points = [
    [n, n],
    [n + 1, n],
    [n + 1, n + 1],
    [n, n + 1],
  ];
  expect(await calculate('geometry', { operation: 'polygon_area', points })).toMatchObject({ area: 1 });
});

it('消元消去成比例的整数行，保留独立的微小列与矛盾的常数列', async () => {
  expect(
    await calculate('matrix', {
      operation: 'determinant',
      matrix: [
        [1, 1, 0],
        [49, 49, 0],
        [0, 0, 1],
      ],
    }),
  ).toEqual({ determinant: 0 });
  expect(
    await calculate('matrix', {
      operation: 'rank',
      matrix: [
        [1e-25, 0],
        [0, 1e8],
      ],
    }),
  ).toEqual({ rank: 2 });
  expect(
    await calculate('equation', {
      operation: 'system_linear',
      coefficients: [
        [1, 1, 1],
        [49, 49, 50],
      ],
    }),
  ).toMatchObject({ type: expect.stringContaining('无解') });
  expect(
    await calculate('equation', {
      operation: 'system_linear',
      coefficients: [
        [1, 1e20],
        [2, 2e20],
      ],
    }),
  ).toMatchObject({ solution: [1e20] });
});
it('负的一次项系数与零常数项也能保留二次方程的两个根', async () => {
  const args = { operation: 'quadratic', a: 1, b: -1e16 };
  expect(await calculate('equation', { ...args, c: 1 })).toMatchObject({ x1: 1e16, x2: 1e-16 });
  expect(await calculate('equation', { ...args, c: 0 })).toMatchObject({ x1: 1e16, x2: 0 });
});
it('负的大数处能算二阶导数，牛顿法在大数起点也能求根', async () => {
  expect(
    (await calculate('calculus', { operation: 'derivative', expression: 'x^2', order: 2, x: -1e12 })).derivative,
  ).toBeCloseTo(2, 5);
  expect((await calculate('calculus', { operation: 'find_root', expression: 'x-3', x: 1e12 })).root).toBeCloseTo(3);
});
it.each([
  ['mod(-2,9007199254740991)', 9007199254740989],
  ['mod(2,-7)', -5],
  ['mod(-2,-7)', -2],
  ['mod(0,7)', 0],
])('取模保留除数的符号 %s', async (expression, result) => {
  expect(await calculate('eval', { expression })).toMatchObject({ result });
});
it.each([
  ['circle', { diameter: 6, area: 9 * Math.PI }],
  ['sphere', { surfaceArea: 36 * Math.PI, volume: expect.closeTo(36 * Math.PI, 12) }],
  ['cylinder', { volume: 36 * Math.PI, lateralArea: 24 * Math.PI }],
] as const)('%s 按半径和所需的高度计算', async (operation, expected) => {
  expect(await calculate('geometry', { operation, radius: 3, height: 4 })).toMatchObject(expected);
});
it('直圆锥斜高应满足勾股定理，允许浮点舍入', async () => {
  const args = { operation: 'cone', radius: 3, height: 4 };
  expect(await calculate('geometry', { ...args, slantHeight: 6 })).toHaveProperty('error');
  expect(await calculate('geometry', { ...args, slantHeight: 5 })).toMatchObject({ slantHeight: 5 });
  const rounded = Math.SQRT2 + Number.EPSILON;
  expect(await calculate('geometry', { ...args, radius: 1, height: 1, slantHeight: rounded })).toMatchObject({
    slantHeight: Math.SQRT2,
  });
});

it('矩阵运算分别使用对应的维度和结果字段', async () => {
  const matrix = [
    [1, 2],
    [3, 4],
  ];
  const run = (operation: string, extra = {}) => calculate('matrix', { operation, matrix, ...extra });
  expect(await run('transpose')).toEqual({
    result: [
      [1, 3],
      [2, 4],
    ],
  });
  expect(await run('scalar_multiply', { matrix: [...matrix, [5, 6]], scalar: 2 })).toEqual({
    result: [
      [2, 4],
      [6, 8],
      [10, 12],
    ],
  });
  expect(await run('trace')).toEqual({ trace: 5 });
  expect(await run('add', { matrix2: matrix })).toEqual({
    result: [
      [2, 4],
      [6, 8],
    ],
  });
  expect(await run('subtract', { matrix2: matrix })).toEqual({
    result: [
      [0, 0],
      [0, 0],
    ],
  });
  expect(await run('multiply', { matrix2: [[1], [0]] })).toEqual({ result: [[1], [3]] });
  expect(await run('dot_product', { vector: [1, 2], vector2: [2, 1] })).toEqual({ dot_product: 4 });
  expect(await run('cross_product', { vector: [1, 2, 3], vector2: [4, 5, 6] })).toEqual({ cross_product: [-3, 6, -3] });
  expect(await run('norm', { vector: [-3, 4] })).toEqual({ l1_norm: 7, l2_norm: 5, linf_norm: 4 });
});
it.each([
  ['multiply', { matrix: [[1, 2]], matrix2: [[1]] }, '维度不兼容'],
  ['add', { matrix: [[1, 2]], matrix2: [[1]] }, '维度不匹配'],
  ['subtract', { matrix: [[1]], matrix2: [[1], [1]] }, '维度不匹配'],
  ['add', { matrix: [[1]] }, '需要 matrix 和 matrix2'],
  ['multiply', { matrix2: [[1]] }, '需要 matrix 和 matrix2'],
  ['trace', { matrix: [[1, 2]] }, '需要方阵'],
  ['trace', {}, '需要 matrix'],
  ['inverse', { matrix: [[1], [1, 2]] }, '矩阵行长度不一致'],
  ['transpose', {}, '需要 matrix'],
  ['dot_product', { vector: [1], vector2: [1, 2] }, '向量长度不匹配'],
  ['cross_product', { vector: [1], vector2: [1, 2, 3] }, '三维向量'],
  ['cross_product', { vector: [1, 2, 3], vector2: [1] }, '三维向量'],
])('矩阵运算 %s 拒绝缺失或维度不匹配的操作数 %o', async (operation, args, error) => {
  expect((await calculate('matrix', { operation, ...args })).error).toContain(error);
});
it('整数列表和二元参数分别按最大公约数与最小公倍数的结果类型返回', async () => {
  expect(await calculate('number_theory', { operation: 'gcd', numbers: [12, 18, 15] })).toEqual({ gcd: 3 });
  expect(await calculate('number_theory', { operation: 'lcm', n: 4, k: 6 })).toEqual({ lcm: '12' });
  expect(await calculate('number_theory', { operation: 'lcm', numbers: [1] })).toHaveProperty('error');
});
it.each([
  ['F', 32, 'K', 273.15],
  ['K', 273.15, 'C', 0],
  ['C', 0, 'F', 32],
] as const)('温度从 %s 的 %s 换算到 %s', async (from, value, to, result) => {
  expect(await calculate('unit_convert', { from, value, to })).toMatchObject({ result });
});
it.each([
  ['C', 'm'],
  ['m', 'F'],
])('温度与长度不能互换 %s 转 %s', async (from, to) => {
  expect(await calculate('unit_convert', { from, value: 1, to })).toHaveProperty('error');
});
it('大自变量处的周期函数仍按局部采样求导', async () => {
  const x = 1e6;
  expect((await calculate('calculus', { operation: 'derivative', x, expression: 'sin(x)' })).derivative).toBeCloseTo(
    Math.cos(x),
    5,
  );
  expect(
    (await calculate('calculus', { operation: 'derivative', x, expression: 'sin(x)', order: 2 })).derivative,
  ).toBeCloseTo(-Math.sin(x), 5);
});

it('单位换算按分类区分质量与长度，未知单位单独报错', async () => {
  const convert = (to: string) => calculate('unit_convert', { value: 2, from: 'kg', to });
  expect(await convert('g')).toMatchObject({ result: 2000, category: '质量' });
  expect((await convert('m')).error).toMatch(/单位不兼容/);
  expect((await convert('unknown')).error).toMatch(/未知单位/);
});
it.each([
  [1, 'sqft', 'sqin', 144],
  [1, 'acre', 'sqft', 43_560],
  [1, 'sqmi', 'acre', 640],
  [15, 'mu', 'ha', 1],
  [1, 'lb', 'oz', 16],
  [1, 'st', 'lb', 14],
  [1, 'lb', 'kg', 0.453_592_37],
  [231, 'gal', 'L', 231 * 3.785_411_784],
  [1, 'gal', 'qt', 4],
  [1, 'gal', 'pt', 8],
  [1, 'gal', 'cup', 16],
  [1, 'gal', 'floz', 128],
  [1, 'gal', 'tbsp', 256],
  [1, 'gal', 'tsp', 768],
  [1, 'knot', 'kmph', 1.852],
  [1, 'ly', 'au', (299_792_458 * 31_557_600) / 149_597_870_700],
  [760, 'torr', 'atm', 1],
  [1, 'mmHg', 'Pa', 13.5951 * 9.806_65],
  [144, 'psi', 'Pa', ((0.453_592_37 * 9.806_65) / 0.0254 ** 2) * 144],
  [1, 'eV', 'J', 1.602_176_634e-19],
  [1, 'BTU', 'J', (4186.8 * 0.453_592_37 * 5) / 9],
  [1, 'hp', 'W', 550 * 0.3048 * 0.453_592_37 * 9.806_65],
  [1, 'PS', 'W', 75 * 9.806_65],
])('单位换算用定义值：%s %s 换成 %s', async (value, from, to, exact) => {
  const { result } = await calculate('unit_convert', { value, from, to });
  expect(Math.abs(Number(result) / exact - 1)).toBeLessThan(1e-14);
});
it('重复小数的方差为零，标准化、相关系数与回归无定义', async () => {
  const data = [0.1, 0.1, 0.1];
  const other = [1, 2, 3];
  for (const operation of ['correlation', 'linear_regression']) {
    for (const [x, y] of [
      [data, other],
      [other, data],
      [data, data],
    ])
      expect((await calculate('statistics', { operation, data: x, data2: y })).error).toMatch(/常量/);
  }
  expect(await calculate('statistics', { operation: 'variance', data })).toMatchObject({
    variance: 0,
    sampleVariance: 0,
  });
  expect(await calculate('statistics', { operation: 'zscore', data })).toHaveProperty('error');
});

it('二分法对整体放大的函数仍返回相同的根', async () => {
  const solve = async (expression: string) =>
    (await calculate('calculus', { operation: 'find_root', method: 'bisection', a: 1, b: 2, expression })).root;
  const root = await solve('x^2-2');
  expect(root).toBeCloseTo(Math.SQRT2, 12);
  expect(await solve('1000000*(x^2-2)')).toBe(root);
  expect(await solve('1000000*(x^2-2.8)')).toBeCloseTo(Math.sqrt(2.8), 12);
});

it('行列式计入交换行的符号和各个主元', async () => {
  const matrix = [
    [0, 3, 1],
    [2, 1, 1],
    [0, 0, 4],
  ];
  expect(await calculate('matrix', { operation: 'determinant', matrix })).toMatchObject({ determinant: -24 });
});
it('二次方程的判别式溢出时返回错误', async () => {
  expect(await calculate('equation', { operation: 'quadratic', a: 1, b: 1e200, c: 1 })).toHaveProperty('error');
});
it('二次方程保留重根及共轭复根，拒绝非有限根', async () => {
  const solve = (a: number, b: number, c: number) => calculate('equation', { operation: 'quadratic', a, b, c });
  expect(await solve(1, -3, 2)).toMatchObject({ x1: 2, x2: 1, discriminant: 1 });
  expect(await solve(1, 2, 1)).toMatchObject({ x: -1, discriminant: 0 });
  expect(await solve(-1, -2, -2)).toMatchObject({ x1: '-1 + 1i', x2: '-1 - 1i' });
  expect(await solve(1, 2, 2)).toMatchObject({ x1: '-1 + 1i', x2: '-1 - 1i', discriminant: -4 });
  expect(await solve(1e-310, 1, 1)).toHaveProperty('error');
  expect(await solve(1e-310, 0, 1e308)).toHaveProperty('error');
  expect(await solve(1e-310, 0.1999, 1e308)).toHaveProperty('error');
});

type Root = { real: number; imag?: number };
async function cubic(a: number, b: number, c: number, d: number) {
  return (await calculate('equation', { operation: 'cubic', a, b, c, d })).roots as Root[];
}
function expectRoots(roots: Root[], ...expected: number[]) {
  const ascending = (a: number, b: number) => a - b;
  expect(roots.map(x => x.real).sort(ascending)).toEqual(expected.sort(ascending).map(x => expect.closeTo(x, 8)));
}
it.each([
  [1, 2, 1e9],
  [-1, -2, -1e9],
  [1, 2, -1e9],
  [-3, 0, 2],
  [-9, 1, 4],
  [1, 2, 3],
  [0, 0, 0],
  [1, 1, 2],
  [-4, -4, 1],
  [-15, -15, -8],
  [2, 2, 2],
])('三次方程保留实根 %s、%s、%s', async (u, v, w) => {
  const roots = await cubic(1, -(u + v + w), u * v + (u + v) * w, -u * v * w);
  expect(roots.every(x => !x.imag)).toBe(true);
  if (u * v * w !== 0) expect(Math.abs(roots[0].real)).toBeCloseTo(Math.max(Math.abs(u), Math.abs(v), Math.abs(w)), 8);
  expectRoots(roots, u, v, w);
});
it.each([-1, 1])('三次方程 x³+x=%s 唯一实根满足原方程', async rhs => {
  const [x] = await cubic(1, 0, 1, -rhs);
  expect(x.real ** 3 + x.real).toBeCloseTo(rhs, 14);
});
it.each([-1, 6])('三次方程系数含小数时，修正实根不把重根拆开，单根为 %s', async w => {
  const a = 0.1;
  const roots = await cubic(a, (12 - w) * a, (36 - 12 * w) * a, -36 * w * a);
  for (const root of roots) expect(root.imag ?? 0).toBeCloseTo(0, 8);
  expectRoots(roots, -6, -6, w);
});
it('三次方程有微小实根时仍保留共轭复根', async () => {
  expect(await cubic(1, -1e-12, 1, -1e-12)).toEqual([
    { real: expect.closeTo(1e-12, 22) },
    { real: expect.closeTo(0, 12), imag: expect.closeTo(1, 12) },
    { real: expect.closeTo(0, 12), imag: expect.closeTo(-1, 12) },
  ]);
});
it('三角形平移到大坐标后与多边形的面积一致', async () => {
  const x = 4e15;
  const points = [
    [x, 0],
    [x + 1, 1],
    [x + 2, 3],
  ];
  const { area } = await calculate('geometry', { operation: 'polygon_area', points });
  expect(area).toBe(0.5);
  expect(
    await calculate('geometry', {
      operation: 'triangle_area',
      point1: points[0],
      point2: points[1],
      point3: points[2],
    }),
  ).toMatchObject({ area });
});
it.each(['roi', 'cagr'])('%s 百分数溢出时返回错误', async operation => {
  expect(
    await calculate('financial', { operation, initialInvestment: 1, finalValue: 1e307, periods: 1 }),
  ).toHaveProperty('error');
});

it.each([0, -2, 1])('对数的底数 %s 须为正数且不能等于一', async base => {
  expect((await calculate('eval', { expression: `log_base(2,${base})` })).error).toMatch(/底数/);
});
it('允许小于一的正数作对数的底数', async () => {
  expect(await calculate('eval', { expression: 'log_base(4,0.5)' })).toMatchObject({ result: -2 });
});

it.each([1, 1e-12, 1e12])('三角形按边长量级 %s 区分浮点舍入与真实高度', async scale => {
  const args = { operation: 'triangle_area', a: 0.1 * scale, b: 0.2 * scale, c: 0.3 * scale };
  for (const sides of [args, { ...args, a: args.c, c: args.a }, { ...args, b: args.c, c: args.b }])
    expect(await calculate('geometry', sides)).toHaveProperty('error');
  expect((await calculate('geometry', { ...args, c: args.c * (1 - 1e-10) })).area).toBeGreaterThan(0);
});

it.each([100000, 131072])('频率为 %s 的正弦在零点的导数等于角频率', async frequency => {
  const out = await calculate('calculus', { operation: 'derivative', expression: `sin(2*pi*${frequency}*x)`, x: 0 });
  expect(out.derivative).toBeCloseTo(2 * frequency * Math.PI, 4);
});
it('高频余弦在零点的二阶导数为负的角频率平方', async () => {
  const out = await calculate('calculus', {
    operation: 'derivative',
    expression: 'cos(2*pi*100000*x)',
    x: 0,
    order: 2,
  });
  expect(Number(out.derivative) / (200000 * Math.PI) ** 2).toBeCloseTo(-1, 6);
});
it.each([1, 2])('绝对值在尖点处的 %s 阶导数不收敛，提示函数不光滑', async order => {
  expect((await calculate('calculus', { operation: 'derivative', expression: 'abs(x)', x: 0, order })).error).toMatch(
    /不光滑/,
  );
});
it('步长缩小到不能区分相邻采样点时拒绝给出导数', async () => {
  expect((await calculate('calculus', { operation: 'derivative', expression: 'sin(x)', x: 1e18 })).error).toMatch(
    /变化太快/,
  );
});
it('数值求导拒绝三阶导数', async () => {
  expect((await calculate('calculus', { operation: 'derivative', expression: 'x^3', x: 1, order: 3 })).error).toMatch(
    /仅支持/,
  );
});
it('二分法说明写明区间内函数要连续', () => {
  expect(tools.get('math_calculus')!.definition.function.description).toContain('区间内函数要连续');
});

it.each([
  'i / 0',
  'complex(Infinity, 2)',
  'complex(2, Infinity)',
  '[complex(2, NaN)]',
])('符号求值拒绝实部或虚部非有限的复数 %s', async expression => {
  expect((await calculate('symbolic', { operation: 'evaluate', expression })).error).toMatch(/有限数/);
});
it('符号求值保留实部和虚部都有限的复数', async () => {
  expect((await calculate('symbolic', { operation: 'evaluate', expression: '2+3i' })).value).toBe('2 + 3i');
});
it.each(['[1,1/0]', '[[1,2],[3,0/0]]'])('符号求值拒绝矩阵中的非有限数 %s', async expression => {
  expect((await calculate('symbolic', { operation: 'evaluate', expression })).error).toMatch(/有限数/);
});
it('符号求值保留有限矩阵', async () => {
  expect((await calculate('symbolic', { operation: 'evaluate', expression: '[1,2]' })).value).toBe('[1, 2]');
});
it('小数取整为零时也没有有限的质因数分解', async () => {
  expect((await calculate('number_theory', { operation: 'prime_factors', n: -0.2 })).error).toMatch(/零/);
});

it('平移到微秒时间戳量级后，方差、偏度、峰度和标准分数的绝对误差小于 1e-12', async () => {
  const offsets = [7, 0, 1, 2, 3, 6, 11];
  const stats = async (data: number[]) => {
    const { mean, variance, sampleVariance, skewness, kurtosis } = await calculate('statistics', {
      operation: 'summary',
      data,
    });
    const { zscores } = await calculate('statistics', { operation: 'zscore', data });
    return { mean, values: [variance, sampleVariance, skewness, kurtosis, ...(zscores as number[])] };
  };
  const original = await stats(offsets);
  const shifted = await stats(offsets.map(x => 1.7e15 + x));
  expect.soft(shifted.mean).toBe(1.7e15 + 30 / 7);
  expect(shifted.values).toHaveLength(4 + offsets.length);
  for (const [i, x] of shifted.values.entries()) {
    expect.soft(Math.abs(Number(x) - Number(original.values[i]))).toBeLessThan(1e-12);
  }
});

it('连续微秒时间戳与序号回归时斜率为一，交换两列后截距反号', async () => {
  const origin = 1760000000000000;
  const index = Array.from({ length: 100 }, (_, i) => i);
  const times = index.map(i => origin + i);
  for (const [data, data2, intercept] of [
    [times, index, -origin],
    [index, times, origin],
  ] as const) {
    expect(await calculate('statistics', { operation: 'linear_regression', data, data2 })).toMatchObject({
      slope: 1,
      intercept,
    });
    expect((await calculate('statistics', { operation: 'correlation', data, data2 })).correlation).toBeCloseTo(1, 12);
  }
});

it('回归截距包含首个样本偏离拟合直线的修正量', async () => {
  const result = await calculate('statistics', { operation: 'linear_regression', data: [1, 2, 3], data2: [3, 4, 7] });
  expect(result.intercept).toBeCloseTo(2 / 3, 12);
});

it('求导步长保持局部，放大函数值后按相对误差判断收敛', async () => {
  const derivative = async (expression: string, x: number) =>
    Number((await calculate('calculus', { operation: 'derivative', expression, x })).derivative);
  expect(await derivative('sqrt(x)', 0.25)).toBeCloseTo(1, 9);
  expect(await derivative('1/(x+1)', 0)).toBeCloseTo(-1, 9);
  expect((await derivative('1e10*exp(x)', 1)) / 1e10).toBeCloseTo(Math.E, 9);
});

it('二阶导数左右极限相反时不能把相消后的零当作收敛', async () => {
  expect(
    (await calculate('calculus', { operation: 'derivative', expression: 'x*abs(x)', x: 0, order: 2 })).error,
  ).toMatch(/不光滑/);
});

it.each([1, 2])('平方根在定义域边缘附近缩小步长后仍能求 %s 阶导数', async order => {
  const x = 0.00004;
  const out = await calculate('calculus', { operation: 'derivative', expression: 'sqrt(x)', x, order });
  const expected = order === 1 ? 0.5 / Math.sqrt(x) : -0.25 / x ** 1.5;
  expect(Number(out.derivative) / expected).toBeCloseTo(1, 6);
});

it('求导时区分没有双侧定义的函数与离散函数的参数错误', async () => {
  const error = async (expression: string) =>
    (await calculate('calculus', { operation: 'derivative', expression, x: 0 })).error;
  expect(await error('sqrt(x)')).toMatch(/不光滑/);
  expect(await error('sqrt(0-x^2)')).toMatch(/不光滑/);
  expect(await error('factorial(x)')).toMatch(/阶乘/);
});

it.each([
  ['5*x+1', 1e6, 1, 5],
  ['3*x+2', 1e6, 1, 3],
  ['x^2+1000000', 1, 1, 2],
  ['x^2+1000000', 3, 2, 2],
  ['x^2+100000000', 1, 1, 2],
])('函数值很大时求导计入舍入误差：%s 在 %s 处的 %s 阶导数为 %s', async (expression, x, order, expected) => {
  const out = await calculate('calculus', { operation: 'derivative', expression, x, order });
  expect(out.derivative).toBeCloseTo(expected, 5);
});

it('函数值太大、算不出相邻采样点的差别时拒绝给出导数', async () => {
  const out = await calculate('calculus', { operation: 'derivative', expression: 'x^2+1000000000', x: 1 });
  expect(out.error).toMatch(/函数值太大/);
});

it('求导的采样点落在分母为零处时换下一个步长', async () => {
  const derivative = async (expression: string) =>
    Number((await calculate('calculus', { operation: 'derivative', expression, x: 0.001 })).derivative);
  expect((await derivative('1/x')) / -1e6).toBeCloseTo(1, 6);
  expect(await derivative('0.0005%x')).toBeCloseTo(0, 6);
});

it.each([
  ['x*exp(-1000000*x^2)', 0, 1, 1],
  ['x^2*exp(-1000000*x^2)', 0, 2, 2],
  ['(1000000+x)-1000000', 0, 1, 1],
  ['x^2*max(0,1-floor(16*abs(x)))', 0, 2, 2],
  ['x^2*min(1,floor(36*abs(x)))', 0, 2, 0],
  ['7', 0, 1, 0],
  ['floor(x)', 0.9, 1, 0],
  ['max(0, x-0.1)', 0, 1, 0],
])('%s 在 %s 处的 %s 阶导数为 %s', async (expression, x, order, expected) => {
  const out = await calculate('calculus', { operation: 'derivative', expression, x, order });
  expect(out.derivative).toBeCloseTo(expected, 6);
});

it.each(['x', '-x'])('二阶求导时单侧三倍步长处有差别，仍能找到平坦区的零导数（%s）', async side => {
  // 粗步长落在抛物线上，缩到约 0.011 时只有三倍步长的一侧落在斜坡上。
  const expression = `x^2*min(1,floor(20*abs(x)))+1e-24*max(0,${side}-0.027)`;
  const out = await calculate('calculus', { operation: 'derivative', expression, x: 0, order: 2 });
  expect(out.derivative).toBe(0);
});

it('采样值全相同但舍入误差超限时求导报未收敛', async () => {
  const out = await calculate('calculus', { operation: 'derivative', expression: '10^16+x', x: 0 });
  expect(out.error).toMatch(/未收敛/);
});

it.each([
  [[0, 1e7], [0, 1], 'y = 1e-7x + 0'],
  [[0, 1], [-1e-8, 2 - 1e-8], 'y = 2x - 1e-8'],
  [[0, 3], [1, 2], 'y = 0.333333x + 1'],
  [[0, 3], [1, 5], 'y = 1.33333x + 1'],
])('回归方程保留小系数并省略末尾的零，横坐标 %j，纵坐标 %j', async (data, data2, equation) => {
  expect((await calculate('statistics', { operation: 'linear_regression', data, data2 })).equation).toBe(equation);
});

it.each([1, 1e-12, 1e12])('二维与三维三角形按坐标量级 %s 区分共线和微小偏离', async scale => {
  for (const dimension of [2, 3]) {
    const point = (...coords: number[]) => coords.slice(0, dimension).map(x => x * scale);
    const area = (y: number) =>
      calculate('geometry', {
        operation: 'triangle_area',
        point1: point(0, 0, 0),
        point2: point(0.1, 0.3, 0.2),
        point3: point(0.3, y, 0.6),
      });
    expect((await area(0.9)).error).toMatch(/共线/);
    expect((await area(0.9 + 1e-10)).area).toBeGreaterThan(0);
  }
});

it('三点接近共线时，退化判定与起点无关', async () => {
  const points = [
    [0, 0],
    [1, 0],
    [1, Number.EPSILON],
  ];
  for (const point1 of points) {
    const [point2, point3] = points.filter(p => p !== point1);
    expect((await calculate('geometry', { operation: 'triangle_area', point1, point2, point3 })).error).toMatch(/共线/);
  }
});

it('单位矩阵只有主对角线为一，交换两行后逆矩阵等于自身', async () => {
  const identity = [
    [1, 0],
    [0, 1],
  ];
  expect((await calculate('matrix', { operation: 'identity', size: 2 })).result).toEqual(identity);
  const matrix = [identity[1], identity[0]];
  expect((await calculate('matrix', { operation: 'inverse', matrix })).result).toEqual(matrix);
});
