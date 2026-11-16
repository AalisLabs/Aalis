import { type RefObject, useEffect, useRef } from 'react';

/**
 * 焦点最后落在哪一块：where 认一个元素属于哪一块，都不属于时回 undefined。一块里有焦点的元素被摘掉或变得不可用、焦点掉到
 * 页面上时，只由这一块自己接；人之后把焦点挪到了别处、焦点再因为别的事掉到页面上的，不归它接。有的浏览器里用鼠标点按钮
 * 不给它焦点（只把原来的焦点放掉）：点在哪也算。只按下、没有点成的（拖滚动条、触屏上滑动列表）不算
 */
export function useFocusOrigin<T>(where: (target: Element) => T | undefined): RefObject<T | undefined> {
  const origin = useRef<T>(undefined);
  const latest = useRef(where);
  latest.current = where;
  useEffect(() => {
    const track = ({ target }: Event) => {
      origin.current = target instanceof Element ? latest.current(target) : undefined;
    };
    document.addEventListener('focusin', track);
    document.addEventListener('click', track, true);
    return () => {
      document.removeEventListener('focusin', track);
      document.removeEventListener('click', track, true);
    };
  }, []);
  return origin;
}
