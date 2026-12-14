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
