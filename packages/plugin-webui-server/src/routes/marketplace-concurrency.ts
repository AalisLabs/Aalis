/** 有界并发地读取市场清单并保持输入顺序。客户端断开时取消剩余工作，返回 undefined。 */
export async function mapMarketplace<T, R>(
  items: readonly T[],
  signal: AbortSignal,
  visit: (item: T) => Promise<R>,
): Promise<R[] | undefined> {
  let next = 0;
  const results: R[] = new Array(items.length);
  try {
    await Promise.all(
      Array.from({ length: Math.min(8, items.length) }, async () => {
        while (!signal.aborted && next < items.length) {
          const index = next++;
          results[index] = await visit(items[index]);
        }
      }),
    );
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  return signal.aborted ? undefined : results;
}
