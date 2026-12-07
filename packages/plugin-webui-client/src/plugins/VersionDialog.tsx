import { useEffect, useState } from 'react';
import { Button } from '../components/Button';
import { Dialog } from '../components/Dialog';
import { Select } from '../components/Select';
import { tr } from '../language';
import { getJson, isRecord } from '../rest';

interface VersionRow {
  version: string;
  channel: 'stable' | 'beta' | 'alpha';
  upgradable: boolean;
}
export function VersionDialog({
  pkg,
  busy,
  onClose,
  onChoose,
}: {
  pkg?: { name: string; version: string; installed: boolean };
  busy: boolean;
  onClose(): void;
  onChoose(version: string, channel: 'stable' | 'beta' | 'prerelease'): void;
}) {
  const [versions, setVersions] = useState<VersionRow[]>([]);
  const [chosen, setChosen] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!pkg) return;
    const controller = new AbortController();
    setVersions([]);
    setChosen('');
    setError('');
    setLoading(true);
    getJson(`/api/marketplace/versions?${new URLSearchParams({ name: pkg.name })}`, controller.signal)
      .then(body => {
        if (!isRecord(body) || !Array.isArray(body.versions)) throw new Error(tr('marketMalformed'));
        const rows = body.versions.filter(
          (row): row is VersionRow =>
            isRecord(row) &&
            typeof row.version === 'string' &&
            (row.channel === 'stable' || row.channel === 'beta' || row.channel === 'alpha') &&
            typeof row.upgradable === 'boolean',
        );
        setVersions(rows);
        setChosen(
          rows.find(row => row.version === pkg.version && row.upgradable)?.version ??
            rows.find(row => row.upgradable)?.version ??
            '',
        );
        setLoading(false);
      })
      .catch(err => {
        if (!controller.signal.aborted) {
          setError((err as Error).message);
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [pkg]);
  const selected = versions.find(row => row.version === chosen);
  return (
    <Dialog
      open={pkg !== undefined}
      title={pkg ? tr('marketVersionsFor', { name: pkg.name }) : ''}
      size="form"
      onClose={onClose}
      footer={
        pkg && (
          <>
            <Button onClick={onClose}>{tr('cancel')}</Button>
            <Button
              variant="primary"
              disabled={!selected?.upgradable || busy}
              onClick={() =>
                selected && onChoose(selected.version, selected.channel === 'alpha' ? 'prerelease' : selected.channel)
              }
            >
              {tr(pkg.installed ? 'marketUpdateVersion' : 'install')}
            </Button>
          </>
        )
      }
    >
      {error && <p role="alert">{error}</p>}
      {!error && loading && <p>{tr('dependenciesLoading')}</p>}
      {!error && !loading && versions.length === 0 && <p>{tr('marketNoVersions')}</p>}
      {versions.length > 0 && (
        <Select
          aria-label={tr('marketChooseVersion')}
          value={chosen}
          options={versions.map(row => ({
            value: row.version,
            label: `${row.version} · ${row.channel}${row.upgradable ? '' : ` · ${tr('marketNoDowngrade')}`}`,
            disabled: !row.upgradable,
          }))}
          onChange={setChosen}
        />
      )}
    </Dialog>
  );
}
