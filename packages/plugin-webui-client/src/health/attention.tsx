import type { AttentionItem } from '@aalis/api-webui';
import type { Localized } from '@aalis/schema-i18n';
import { createContext, type ReactNode, useContext, useEffect, useMemo, useReducer } from 'react';
import { useConnection } from '../connection';
import { tr } from '../language';
import { unmetOf } from '../plugins/list';
import { isRecord, issuesOf, useJson } from '../rest';

// 「需要处理」：整页取一份，收到 attention.changed 或管理连接重连后重取。首页摘要、插件详情、运行状况与标签页标题都读它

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

/** 插件项缺与在等的各条形状不对的只丢这一项，别的照常 */
const readable = (item: unknown): item is Record<string, unknown> =>
  isRecord(item) &&
  (item.kind !== 'plugin' || (unmetOf(item.lacking) !== undefined && unmetOf(item.waiting) !== undefined));

/** 插件项的不合法值与插件列表同样核：缺路径或说明的项丢掉 */
function parse(body: unknown): Localized<AttentionItem>[] {
  if (!isRecord(body) || !Array.isArray(body.items)) throw new Error(tr('attentionMalformed'));
  const items = body.items.filter(readable);
  return items.map(item =>
    item.kind === 'plugin' ? { ...item, invalid: issuesOf(item.invalid) } : item,
  ) as Localized<AttentionItem>[];
}

export function AttentionProvider({ children }: { children: ReactNode }) {
  const { admin } = useConnection();
  const [version, reload] = useReducer((n: number) => n + 1, 0);
  const { value, error } = useJson('/api/attention', parse, version);

  useEffect(() => {
    const offs = [admin.on('attention.changed', reload), admin.onReconnect(reload)];
    return () => {
      for (const off of offs) off();
    };
  }, [admin]);

  const attention = useMemo<Attention>(() => ({ items: value, error, retry: reload }), [value, error]);
  return <Context.Provider value={attention}>{children}</Context.Provider>;
}
