/** 各键的队尾：一个键在途的最后一件；都交完时摘掉 */
export type Tails = Map<string, Promise<unknown>>;

/**
 * 同一个键的各件按调用的先后交付。prepare 从调用时就开始、各件同时做，做完交回轮到它时要做的那一步；这一步排队：
 * 前面几件的都做完、这一件也备好了才做。不同的键互不等待。备的时候或那一步里抛的错交给 onError，不拦后面的。
 * 没有在途的键不留在 tails 里
 */
export function inOrder(
  tails: Tails,
  key: string,
  prepare: () => Promise<() => Promise<unknown>>,
  onError: (err: unknown) => void,
): void {
  const prepared = prepare();
  // 轮到它之前就被拒的先接住，轮到时由下面那条链报
  prepared.catch(() => {});
  const tail = (tails.get(key) ?? Promise.resolve())
    .then(() => prepared)
    .then(deliver => deliver())
    .catch(onError)
    .finally(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
  tails.set(key, tail);
}
