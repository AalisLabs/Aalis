import { useState } from 'react';
import { Link } from 'react-router';
import { Button } from '../components/Button';
import type { TableColumn } from '../components/Table';
import { listTime } from '../format';
import { tr } from '../language';
import type { SessionSummary } from '../protocol/session-client';
import { paths } from '../routes';
import { useSessionActions } from './actions';

export const sessionTime = (at: number) => <time dateTime={new Date(at).toISOString()}>{listTime(at)}</time>;

export const nameColumn = (): TableColumn<SessionSummary> => ({
  key: 'name',
  label: tr('name'),
  primary: true,
  render: s => <Link to={paths.session(s.id)}>{s.title}</Link>,
  sortValue: s => s.title,
});

export function useSessionSelection(rows: readonly SessionSummary[], action: 'archive' | 'unarchive') {
  const actions = useSessionActions();
  const [selected, onChange] = useState<ReadonlySet<string>>(new Set());
  return {
    selected,
    onChange,
    rowLabel: (s: SessionSummary) => s.title,
    actions: (keys: string[]) => {
      const selectedKeys = new Set(keys);
      const chosen = rows.filter(s => selectedKeys.has(s.id));
      return (
        <>
          <Button
            onClick={() => {
              actions[action](chosen);
              onChange(new Set());
            }}
          >
            {tr(action === 'archive' ? 'archive' : 'restore')}
          </Button>
          <Button variant="text" danger onClick={() => actions.remove(chosen)}>
            {tr('delete')}
          </Button>
        </>
      );
    },
  };
}
