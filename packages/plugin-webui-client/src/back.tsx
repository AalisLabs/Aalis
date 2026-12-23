import { createContext, type ReactNode, useCallback, useContext, useEffect, useLayoutEffect, useRef } from 'react';
import { useLocation, useNavigate, useNavigationType } from 'react-router';

// 回上一层：上一条历史就是上一层时退回去，系统返回与浏览器后退就不会再回到刚离开的这一层；否则换掉当前这条。
// 为此记下本页里走过的地址：换地址时丢掉当前这条之后的再追加，替换换掉当前这条，后退与前进挪到那一条；到了本页没记过的
// 地方（刷新之前的历史）不知道前后，从这一条重新记

interface Entry {
  key: string;
  path: string;
}

const CurrentLocation = createContext<() => ReturnType<typeof useLocation> | undefined>(() => undefined);

/** 只有发起操作时的地址仍是当前这一条，回执才能接着导航。列表刷新可能先卸载发起操作的组件。 */
export function useStillHere() {
  const location = useLocation();
  const current = useContext(CurrentLocation);
  return () => current() === location;
}

const PreviousPath = createContext<() => string | undefined>(() => undefined);
const ForgetPrevious = createContext<() => void>(() => {});

export function HistoryTrail({ children }: { children: ReactNode }) {
  const location = useLocation();
  const type = useNavigationType();
  const active = useRef<typeof location>(undefined);
  useLayoutEffect(() => {
    active.current = location;
    return () => {
      active.current = undefined;
    };
  }, [location]);
  const current = useCallback(() => active.current, []);
  const trail = useRef<{ entries: Entry[]; at: number }>({ entries: [], at: -1 });

  useEffect(() => {
    const { entries, at } = trail.current;
    const entry = { key: location.key, path: location.pathname + location.search };
    if (entries[at]?.key === entry.key) return;
    if (type === 'POP') {
      const known = entries.findIndex(each => each.key === entry.key);
      trail.current = known < 0 ? { entries: [entry], at: 0 } : { entries, at: known };
    } else if (type === 'REPLACE' && at >= 0) {
      entries[at] = entry;
    } else {
      trail.current = { entries: [...entries.slice(0, at + 1), entry], at: at + 1 };
    }
  }, [location, type]);

  const previous = useCallback(() => trail.current.entries[trail.current.at - 1]?.path, []);
  const forget = useCallback(() => {
    const { entries, at } = trail.current;
    trail.current = { entries: entries.slice(at, at + 1), at: 0 };
  }, []);
  return (
    <CurrentLocation.Provider value={current}>
      <PreviousPath.Provider value={previous}>
        <ForgetPrevious.Provider value={forget}>{children}</ForgetPrevious.Provider>
      </PreviousPath.Provider>
    </CurrentLocation.Provider>
  );
}

/**
 * 页面上画了会自己跳转的框架时调：框架里点一次链接，浏览器的历史也多一条，后退先退它。从当前这条重新记，回上一层就换掉
 * 当前这条
 */
export const useForgetPrevious = () => useContext(ForgetPrevious);

/** 回到上一层的地址 to */
export function useBack(): (to: string) => void {
  const previous = useContext(PreviousPath);
  const navigate = useNavigate();
  return useCallback(
    (to: string) => {
      if (previous() === to) navigate(-1);
      else navigate(to, { replace: true });
    },
    [previous, navigate],
  );
}
