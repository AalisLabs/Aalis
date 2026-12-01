/** 记下 promise 落定了没有（成功、失败都算）：交回的函数在落定之前回 false */
export function settledFlag(promise: Promise<unknown>): () => boolean {
  let settled = false;
  promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  return () => settled;
}
