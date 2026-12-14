/** 样本自行计时并核实结果。预热三次，取随后七次耗时的中位数。 */
export async function medianTime(sample: () => Promise<number>): Promise<number> {
  const times: number[] = [];
  for (let i = 0; i < 10; i++) {
    const elapsed = await sample();
    if (i >= 3) times.push(elapsed);
  }
  return times.sort((a, b) => a - b)[3];
}
