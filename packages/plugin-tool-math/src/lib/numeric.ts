export function readOperation({ operation }: Record<string, unknown>): string {
  if (typeof operation !== 'string') throw new Error('operation 必须是字符串');
  return operation;
}

/** 只在省略可选参数时采用默认值。 */
export function finite(value: unknown, fallback?: number): number {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('需要有限数');
  return value;
}

export function vector(value: unknown): number[] {
  if (!Array.isArray(value) || !value.length || !value.every(Number.isFinite)) throw new Error('需要非空的有限数数组');
  return value;
}

export function assertMatrix(m: number[][]): void {
  if (!Array.isArray(m) || !m.length) throw new Error('需要非空矩阵');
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
