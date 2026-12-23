/** 逐项做，同时在做的至多 width 项，结果照原来的先后；有做不成的抛第一个的错 */
export async function inPool<T, R>(items: readonly T[], width: number, act: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const work = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await act(items[i]);
    }
  };
  await Promise.all(Array.from({ length: width }, work));
  return results;
}
