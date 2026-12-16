import type { DateGroup } from '@aalis/api-session-protocol';
import { useCallback, useEffect } from 'react';
import { useSessionClient } from '../connection';
import { age } from '../format';
import { text, tr } from '../language';
import type { SessionClient, SessionSummary } from '../protocol/session-client';
import { useSessionQuery } from '../settings/setting-rows';
import { t } from '../texts';

// 已归档的会话按最后一次对话的日子分组：有哪些组由会话服务给出（日子按服务进程的时区），左栏的归档区与归档页共用

/** 最后一次对话的时刻：最后一轮结束的时刻，没对话过的按建档时刻。已归档的按它分组与排序 */
export const talkedAt = (s: SessionSummary) => s.lastTurn?.endedAt ?? s.createdAt;

/** 一组的范围：最后一次对话落在 [from, to) 的会话，今天没有 to */
export type DateRange = { from: number; to?: number };

/** 只要日期组：会话取一个 */
const requestDates = async (client: SessionClient) =>
  (await client.request('sessions/list', { archived: true, limit: 1 })).dates ?? [];

/** 日期组：打开时取一次，会话列表有推送（归档、恢复、在已归档的会话里跑一轮都可能挪组）与重连后重取 */
export function useArchiveDates() {
  const client = useSessionClient();
  const more = useCallback((load: () => void) => [client.on('sessions/changed', load)], [client]);
  const query = useSessionQuery(requestDates, more);
  const { value, retry } = query;
  useEffect(() => {
    const loaded = Date.now();
    const resume = () => {
      if (document.visibilityState === 'visible' && age(loaded) !== 'today') retry();
    };
    document.addEventListener('visibilitychange', resume);
    return () => document.removeEventListener('visibilitychange', resume);
  }, [value, retry]);
  return query;
}

const RECENT = {
  today: t('archiveToday'),
  yesterday: t('archiveYesterday'),
  last7: t('archiveLast7'),
  last30: t('archiveLast30'),
};

/** 组头写的日期：今天、昨天、近 7 天、近 30 天、几月、哪一年 */
export function dateLabel(group: DateGroup): string {
  if (group.span === 'month') return tr('archiveMonth', { month: group.month });
  if (group.span === 'year') return tr('archiveYear', { year: String(group.year) });
  return text(RECENT[group.span]);
}

/** 往年里的一个月：组头只写月，读屏名带上年 */
export const yearMonthLabel = (year: number, month: number) =>
  tr('archiveYearMonth', { year: String(year), month: tr('archiveMonth', { month }) });
