export function operationHandler<Op extends string>(run: (op: Op, args: Record<string, unknown>) => string) {
  return async (args: Record<string, unknown>) => {
    try {
      return run(args.operation as Op, args);
    } catch (err) {
      return JSON.stringify({ error: (err as Error).message });
    }
  };
}

export function crossProduct(u: number[], v: number[]) {
  return [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
}

export class NonFiniteError extends Error {}

export const sum = (data: number[], origin = 0) => data.reduce((a, b) => a + (b - origin), 0);
export const mean = (data: number[], origin = 0) => sum(data, origin) / data.length;

/** 只在省略可选参数时采用默认值。 */
export function finite(value: unknown, fallback?: number): number {
  if (value === undefined && fallback !== undefined) return fallback;
  if (!Number.isFinite(value)) throw new NonFiniteError('需要有限数');
  return value as number;
}

export function vector(input: unknown): number[] {
  const value = input as number[] | undefined;
  if (!value?.length || !value.every(Number.isFinite)) throw new Error('需要非空的有限数数组');
  return value;
}

export function assertMatrix(m: number[][] | undefined): asserts m is number[][] {
  if (!m?.length) throw new Error('需要非空矩阵');
  for (const row of m) if (vector(row).length !== m[0].length) throw new Error('矩阵行长度不一致');
}

/** 嵌套的矩阵、解和分期明细里也不能把溢出写成 null。 */
export function resultJson(result: object): string {
  return JSON.stringify(result, (_, value) => (typeof value === 'number' ? finite(value) : value));
}

/** 消元的舍入误差随规模累积。按原矩阵各列的量级分别判零，常数列与其他列不抬高微小列的阈值。 */
export function columnTolerance(matrix: number[][], col: number): number {
  let scale = 0;
  for (const row of matrix) scale = Math.max(scale, Math.abs(row[col]));
  return scale * Number.EPSILON * Math.max(matrix.length, matrix[0].length);
}

/** 部分选主元，整列剩下的数都在误差范围内时没有主元。 */
export function pivotIndex(a: number[][], original: number[][], start: number, col: number): number {
  let best = start;
  for (let row = start + 1; row < a.length; row++) {
    if (Math.abs(a[row][col]) > Math.abs(a[best][col])) best = row;
  }
  return Math.abs(finite(a[best][col])) <= columnTolerance(original, col) ? -1 : best;
}

export function vectorLength(values: number[]): number {
  return finite(values.reduce((length, v) => Math.hypot(length, v), 0));
}
