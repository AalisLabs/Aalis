import { StatusText } from '../components/StatusText';
import { text, tr } from '../language';
import type { SessionSummary } from '../protocol/session-client';
import { t } from '../texts';

/** 会话的状态，要紧的在前：出错、被打断、完成未读、运行中。列表与房间表都按这个先后排 */
const STATUS_ORDER = ['error', 'interrupted', 'unread', 'running'] as const;

/** 会话此刻最要紧的一种状态，一种状态一种表达 */
export const statusOf = (s: SessionSummary) => STATUS_ORDER.find(status => s[status]);

/** 按状态排时的先后，没有状态的在后 */
export const statusRank = (status: ReturnType<typeof statusOf>) =>
  status === undefined ? STATUS_ORDER.length : STATUS_ORDER.indexOf(status);

const TEXT = {
  error: t('error'),
  interrupted: t('turnInterrupted'),
  running: t('running'),
};

/**
 * 写成一句的状态：出错、被打断写最近一轮的原因，没有原因时写「出错」「被打断」；被打断用需要处理的颜色；完成未读不写字，只靠
 * 行首标记与加粗
 */
export function SessionStatus({ session, status }: { session: SessionSummary; status: keyof typeof TEXT }) {
  return (
    <StatusText state={status === 'interrupted' ? 'attention' : status}>
      {status === 'error' || status === 'interrupted' ? (session.reason ?? text(TEXT[status])) : text(TEXT[status])}
    </StatusText>
  );
}

/** 在跑的后台工作数，会话头部、左栏与运行状况同一个说法 */
export const backgroundLabel = (count: number) => tr('backgroundCount', { count });

/** 有后台工作时写一句「后台 N」，带转动 */
export function BackgroundStatus({ count }: { count: number }) {
  return <StatusText state="running">{backgroundLabel(count)}</StatusText>;
}
