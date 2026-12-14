import { useCallback, useRef } from 'react';

/** 同一份数据的读写共用代次，发起时取得判断这次请求是否仍是最新一次的函数。 */
export function useLatestRequest() {
  const latest = useRef(0);
  return useCallback(() => {
    const mine = ++latest.current;
    return () => mine === latest.current;
  }, []);
}
