import type { SessionMethodParams } from '@aalis/api-session-protocol';
import { useEffect, useState } from 'react';
import { useSessionClient } from '../connection';
import { listText } from '../format';
import { tr } from '../language';

// 删除与取消登记工作区的确认框里列出会一起停掉的：子会话与会话名下在跑或排好要跑的各类（sessions/holdings）

type HoldingsParams = SessionMethodParams<'sessions/holdings'>;

/**
 * 确认框里的一行：挂上时与 params 换了内容时请求一次，换了内容或卸下之后才回来的不用；没有会一起停掉的不显示，请求失败写明
 * 列不出与原因。withChildren 为 false 时不列子会话（取消登记工作区的说明里已经数进了会话数）
 */
export function HoldingsLine({ params, withChildren }: { params: HoldingsParams; withChildren: boolean }) {
  const client = useSessionClient();
  // 按内容认是不是同一个对象：调用方每次渲染都可以新建 params
  const key = JSON.stringify(params);
  const [line, setLine] = useState<{ key: string; text?: string }>();

  useEffect(() => {
    let stale = false;
    client.request('sessions/holdings', JSON.parse(key) as HoldingsParams).then(
      ({ children, items }) => {
        if (stale) return;
        const parts = [
          ...(withChildren && children > 0 ? [{ label: tr('holdingsChildren'), count: children }] : []),
          ...items,
        ].map(item => tr('holdingsItem', item));
        setLine({ key, text: parts.length > 0 ? tr('deleteHoldings', { items: listText(parts) }) : undefined });
      },
      (err: unknown) => {
        if (!stale) setLine({ key, text: tr('holdingsUnknown', { error: (err as Error).message }) });
      },
    );
    return () => {
      stale = true;
    };
  }, [client, key, withChildren]);

  // 换了内容、这一次的回应还没到时不显示上一次的
  const text = line?.key === key ? line.text : undefined;
  return text === undefined ? null : <p>{text}</p>;
}
