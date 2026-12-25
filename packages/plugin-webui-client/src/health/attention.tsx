import type { AttentionItem } from '@aalis/api-webui';
import type { Localized } from '@aalis/schema-i18n';
import { createContext, type ReactNode, useContext, useMemo, useReducer } from 'react';
import { useAdminRefresh } from '../connection';
import { tr } from '../language';
import { useJson } from '../rest';

// 「需要处理」：整页取一份，收到 attention.changed 或每次管理连接建立后重取。首页摘要、插件详情、运行状况与标签页标题都读它

interface Attention {
  /** 没取到之前为 undefined；重取失败时留着上一次的 */
  items?: readonly Localized<AttentionItem>[];
  error?: Error;
  retry(): void;
}

const Context = createContext<Attention | undefined>(undefined);

export function useAttention(): Attention {
  const attention = useContext(Context);
  if (!attention) throw new Error(tr('attentionOutsideProvider'));
  return attention;
}

export function AttentionProvider({ children }: { children: ReactNode }) {
  const [version, reload] = useReducer((n: number) => n + 1, 0);
  const { value, error } = useJson<'GET /api/attention'>('/api/attention', version);

  useAdminRefresh('attention.changed', reload);

  const attention = useMemo<Attention>(() => ({ items: value?.items, error, retry: reload }), [value, error]);
  return <Context.Provider value={attention}>{children}</Context.Provider>;
}
