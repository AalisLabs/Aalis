import type { DateGroup } from '@aalis/api-session-protocol';
import type { TextRef } from '@aalis/schema-i18n';
import { Archive } from 'lucide-react';
import { FetchError } from '../components/FetchError';
import { Panel } from '../components/Panel';
import { Table, type TableColumn } from '../components/Table';
import { compareText } from '../format';
import { text, tr } from '../language';
import { SESSION_PROTOCOL, useProvider } from '../plugins/list';
import type { SessionSummary, WorkspaceGroup } from '../protocol/session-client';
import { paths, useFilterParams } from '../routes';
import { SessionGate } from '../shell/SessionGate';
import { Main } from '../shell/Shell';
import { t } from '../texts';
import { type DateRange, dateLabel, talkedAt, useArchiveDates } from './archive';
import { useSessionList } from './live-list';
import { nameColumn, sessionTime, useSessionSelection } from './table';
import { placeText } from './workspaces';

// 归档页：已归档的根会话一次取全（与左栏归档区同一个列表方法），筛选、排序、搜索与分页都在客户端，筛选写进地址。
// 时间按会话服务给的日期组筛，组与范围同左栏归档区；种类即左栏的两区；场所是会话所在的工作区或聊天窗口，没有场所的算默认
// 工作区（同左栏）。按标题搜；批量动作只有恢复与删除

const KINDS = { owner: t('mine'), rooms: t('rooms') } satisfies Record<SessionSummary['section'], TextRef>;

/** 日期组在地址里的写法：近几天的写组名，今年的月写 month-月，往年写年 */
const dateValue = (group: DateGroup) =>
  group.span === 'month' ? `month-${group.month}` : group.span === 'year' ? String(group.year) : group.span;

function timeField(dates: readonly DateGroup[]) {
  return {
    key: 'time',
    label: tr('lastTalked'),
    options: dates.map(group => ({ value: dateValue(group), label: dateLabel(group) })),
    matches: (s: SessionSummary, value: string) => {
      const range: DateRange | undefined = dates.find(group => dateValue(group) === value);
      const at = talkedAt(s);
      return range !== undefined && at >= range.from && (range.to === undefined || at < range.to);
    },
  };
}

const kindField = () => ({
  key: 'kind',
  label: tr('kind'),
  options: Object.entries(KINDS).map(([value, label]) => ({ value, label: text(label) })),
  matches: (s: SessionSummary, value: string) => s.section === value,
});

/** 场所的筛选：出现过的工作区与聊天窗口，按叫法排 */
function placeField(sessions: readonly SessionSummary[], workspaces: readonly WorkspaceGroup[]) {
  const keyOf = (s: SessionSummary) => s.place?.key ?? workspaces[0]?.key;
  const places = new Map<string, string>();
  for (const s of sessions) {
    const key = keyOf(s);
    const label = placeText(s.place, workspaces);
    if (key !== undefined && label !== undefined) places.set(key, label);
  }
  return {
    key: 'place',
    label: tr('location'),
    options: [...places].map(([value, label]) => ({ value, label })).sort((a, b) => compareText(a.label, b.label)),
    matches: (s: SessionSummary, value: string) => keyOf(s) === value,
  };
}

export function ArchivePage() {
  const list = useSessionList({ archived: true });
  const dates = useArchiveDates();
  const sessions = useProvider(SESSION_PROTOCOL);
  const rows = list.sessions ?? [];
  const selection = useSessionSelection(rows, 'unarchive');
  const filterFields = [timeField(dates.value ?? []), kindField(), placeField(rows, list.workspaces)];
  const filter = useFilterParams(filterFields.map(field => field.key));
  const error = list.error ?? dates.error;

  const columns: TableColumn<SessionSummary>[] = [
    nameColumn(),
    { key: 'kind', label: tr('kind'), render: s => text(KINDS[s.section]) },
    { key: 'place', label: tr('location'), render: s => placeText(s.place, list.workspaces) },
    {
      key: 'talked',
      label: tr('lastTalked'),
      primary: true,
      render: s => sessionTime(talkedAt(s)),
      sortValue: talkedAt,
    },
  ];

  return (
    <Main>
      <Panel icon={Archive} title={tr('allArchived')} back={paths.home}>
        <SessionGate>
          <div className="table-page">
            {error ? (
              <FetchError
                what={tr('archived')}
                error={error}
                retry={list.error ? list.retry : dates.retry}
                source={sessions}
              />
            ) : (
              list.sessions &&
              dates.value && (
                <Table
                  label={tr('allArchived')}
                  rows={list.sessions}
                  rowKey={s => s.id}
                  columns={columns}
                  empty={tr('noArchived')}
                  search={s => s.title}
                  filter={{ fields: filterFields, ...filter }}
                  selection={selection}
                />
              )
            )}
          </div>
        </SessionGate>
      </Panel>
    </Main>
  );
}
