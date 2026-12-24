import type { BoundTools } from '@aalis/api-tools';
import { finite, mean, operationHandler, resultJson, sum, vector } from '../lib/numeric.js';

const operations = [
  'summary',
  'mean',
  'median',
  'mode',
  'variance',
  'stdev',
  'percentile',
  'correlation',
  'linear_regression',
  'zscore',
  'describe',
] as const;
export function registerStatisticsTools(tools: BoundTools): void {
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'math_statistics',
        description:
          '对数值数组执行统计分析。支持的操作：summary(综合统计)、mean(均值)、median(中位数)、mode(众数)、variance(方差)、stdev(标准差)、percentile(百分位数)、correlation(皮尔逊相关系数)、linear_regression(线性回归)、zscore(Z分数标准化)、describe(描述性统计)',
        parameters: {
          type: 'object',
          properties: {
            operation: {
              type: 'string',
              description: '统计操作类型',
              enum: operations,
            },
            data: {
              type: 'array',
              items: { type: 'number' },
              description: '数值数组（必需）',
            },
            data2: {
              type: 'array',
              items: { type: 'number' },
              description: '第二组数据（用于 correlation、linear_regression）',
            },
            percentile: {
              type: 'number',
              description: '百分位数值 0-100（用于 percentile 操作）',
            },
          },
          required: ['operation', 'data'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    parallel: true,
    handler: operationHandler((op: (typeof operations)[number], args) => {
      const { data: first, data2: other, percentile: quantile } = args;
      const data = vector(first);
      switch (op) {
        case 'summary':
        case 'describe':
          return resultJson(describeSummary(data));
        case 'mean':
          return resultJson({ mean: data[0] + mean(data, data[0]) });
        case 'median':
          return resultJson({ median: median(sortedData(data)) });
        case 'mode':
          return JSON.stringify({ mode: mode(data) });
        case 'variance':
        case 'stdev': {
          if (data.length < 2) throw new Error('样本至少需要两项');
          const { variance, sampleVariance } = moments(data);
          return resultJson(
            op === 'variance'
              ? { variance, sampleVariance }
              : { stdev: Math.sqrt(variance), sampleStdev: Math.sqrt(sampleVariance) },
          );
        }
        case 'percentile': {
          const p = finite(quantile);
          if (p < 0 || p > 100) return JSON.stringify({ error: '百分位数应在 0-100 之间' });
          return resultJson({ percentile: p, value: percentile(sortedData(data), p) });
        }
        case 'correlation':
        case 'linear_regression': {
          const data2 = vector(other);
          if (data2.length !== data.length) throw new Error('需要两组等长的数据');
          return resultJson(regression(data, data2, op === 'correlation'));
        }
        case 'zscore':
          return resultJson({ zscores: zscores(data) });
      }
    }),
  });
}

// ===== 统计函数 =====

function sortedData(data: number[]) {
  return [...data].sort((a, b) => a - b);
}
function median(sorted: number[]): number {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function mode(data: number[]): number[] {
  const freq = new Map<number, number>();
  let maxFreq = 0;
  for (const v of data) {
    const count = (freq.get(v) ?? 0) + 1;
    freq.set(v, count);
    maxFreq = Math.max(maxFreq, count);
  }
  return [...freq.entries()].filter(([, f]) => f === maxFreq).map(([v]) => v);
}

const isConstant = (data: number[]) => data.every(x => x === data[0]);

function moments(data: number[]) {
  // 各阶中心矩和标准分数都用相对首项的均值，只有输出均值时才加回首项。
  const m = mean(data, data[0]);
  const squares = finite(data.reduce((s, x) => s + (x - data[0] - m) ** 2, 0));
  return { mean: m, variance: squares / data.length, sampleVariance: squares / (data.length - 1) };
}
function percentile(sorted: number[], p: number) {
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function regression(x: number[], y: number[], correlationOnly: boolean) {
  if (isConstant(x) || isConstant(y)) throw new Error('常量序列的相关系数或决定系数无定义');
  const n = x.length;
  // 先平移再求均值，避免时间戳等大基数吞掉相邻样本的差值。
  const mx = mean(x, x[0]),
    my = mean(y, y[0]);
  let ssxy = 0,
    ssxx = 0,
    ssyy = 0;
  for (let i = 0; i < n; i++) {
    const dx = x[i] - x[0] - mx,
      dy = y[i] - y[0] - my;
    ssxy += dx * dy;
    ssxx += dx * dx;
    ssyy += dy * dy;
  }
  const correlation = ssxy / Math.sqrt(finite(ssxx)) / Math.sqrt(finite(ssyy));
  if (correlationOnly) return { correlation };
  const slope = ssxy / ssxx;
  const intercept = y[0] - slope * x[0] + (my - slope * mx);
  const rSquared = correlation ** 2;
  const sign = intercept >= 0 ? '+' : '-';
  const coefficient = (value: number) => Number(value.toPrecision(6));
  const equation = `y = ${coefficient(slope)}x ${sign} ${coefficient(Math.abs(intercept))}`;
  return { slope, intercept, rSquared, equation };
}

function zscores(data: number[]): number[] {
  const { mean: m, variance } = moments(data);
  const s = Math.sqrt(variance);
  if (!s) throw new Error('常量序列无法标准化');
  return data.map(x => (x - data[0] - m) / s);
}

function describeSummary(data: number[]) {
  const sorted = sortedData(data);
  const n = data.length;
  const { mean: m, variance, sampleVariance } = moments(data);
  const q1 = percentile(sorted, 25),
    q3 = percentile(sorted, 75);
  const sampleStdev = Math.sqrt(sampleVariance);
  return {
    count: n,
    mean: data[0] + m,
    sum: sum(data),
    median: median(sorted),
    mode: mode(data),
    min: sorted[0],
    max: sorted[n - 1],
    range: sorted[n - 1] - sorted[0],
    variance,
    stdev: Math.sqrt(variance),
    q1,
    q3,
    iqr: q3 - q1,
    ...(n >= 2 ? { sampleVariance, sampleStdev } : {}),
    ...(n >= 3 && sampleStdev > 0 ? { skewness: skewness(data, m, sampleStdev) } : {}),
    ...(n >= 4 && sampleStdev > 0 ? { kurtosis: kurtosis(data, m, sampleStdev) } : {}),
  };
}
function skewness(data: number[], m: number, s: number) {
  const n = data.length;
  const sum = data.reduce((acc, x) => acc + ((x - data[0] - m) / s) ** 3, 0);
  return (n / ((n - 1) * (n - 2))) * sum;
}

function kurtosis(data: number[], m: number, s: number) {
  const n = data.length;
  const sum = data.reduce((acc, x) => acc + ((x - data[0] - m) / s) ** 4, 0);
  const excess = ((n * (n + 1)) / ((n - 1) * (n - 2) * (n - 3))) * sum - (3 * (n - 1) ** 2) / ((n - 2) * (n - 3));
  return excess;
}
