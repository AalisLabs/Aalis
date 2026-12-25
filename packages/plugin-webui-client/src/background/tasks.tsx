import { createContext, type ReactNode, useContext, useEffect, useMemo, useReducer, useState } from 'react';
import { useSessionClient } from '../connection';
import { tr } from '../language';
import { type BackgroundTask, ConnectionLostError, RequestError } from '../protocol/session-client';

// 后台任务：整页一份全部会话的任务，握手（含重连后）时取 background/list，之后按 background/changed 的增量更新。
// 没有后台任务登记（unsupported）时按没有任务。「后台」标签、时间线里转了后台的工具卡与运行状况的「正在运行」都读它

interface Background {
  /** 按任务 id；取到以前为 undefined，重取失败时留着上一次的 */
  tasks?: ReadonlyMap<string, BackgroundTask>;
  error?: Error;
  retry(): void;
}

const Context = createContext<Background | undefined>(undefined);

export function useBackground(): Background {
  const background = useContext(Context);
  if (!background) throw new Error(tr('backgroundOutsideProvider'));
  return background;
}

export function BackgroundProvider({ children }: { children: ReactNode }) {
  const client = useSessionClient();
  const [attempt, retry] = useReducer((n: number) => n + 1, 0);
  const [state, setState] = useState<Pick<Background, 'tasks' | 'error'>>({});

  useEffect(() => {
    let disposed = false;

    async function load(): Promise<void> {
      try {
        const { tasks } = await client.request('background/list', {});
        if (!disposed) setState({ tasks: new Map(tasks.map(task => [task.id, task])) });
      } catch (err) {
        // 断线时等重连以后重取
        if (disposed || err instanceof ConnectionLostError) return;
        const absent = err instanceof RequestError && err.reason === 'unsupported';
        setState(current => (absent ? { tasks: new Map() } : { ...current, error: err as Error }));
      }
    }

    // 同一条连接上先后有序：取回来的列表里已有它之前推来的变化
    const offChanged = client.on('background/changed', ({ upserts, removes }) =>
      setState(current => {
        if (!current.tasks) return current;
        const tasks = new Map(current.tasks);
        for (const task of upserts) tasks.set(task.id, task);
        for (const id of removes) tasks.delete(id);
        return { ...current, tasks };
      }),
    );
    const offReady = client.onReady(() => void load());
    return () => {
      disposed = true;
      offChanged();
      offReady();
    };
  }, [client, attempt]);

  const value = useMemo<Background>(() => ({ ...state, retry }), [state]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
