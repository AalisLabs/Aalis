import { useCallback, useLayoutEffect, useRef } from 'react';

/** 同一份数据的读写共用代次，发起时取得判断这次请求是否仍是最新一次的函数。 */
export function useLatestRequest(target?: unknown) {
  const latest = useRef(0);
  // 换目标或卸载后，回执不能再写回这次打开的界面。
  useLayoutEffect(
    () => () => {
      latest.current++;
    },
    [target],
  );
  return useCallback(() => {
    const mine = ++latest.current;
    return () => mine === latest.current;
  }, []);
}
