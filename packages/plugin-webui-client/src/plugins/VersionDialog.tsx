import { LoaderCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button } from '../components/Button';
import { Dialog } from '../components/Dialog';
import { Select } from '../components/Select';
import { fullTime, partsText } from '../format';
import { tr } from '../language';
import { getJson, isRecord } from '../rest';

interface VersionRow {
  version: string;
  channel: 'stable' | 'beta' | 'alpha';
  upgradable: boolean;
}
interface VersionDetails {
  publishedAt?: string;
  dependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
  optionalDependencies: Record<string, string>;
  service?: { required?: string[]; optional?: string[]; provides?: string[] };
}

function stringMap(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every(item => typeof item === 'string');
}

function readDetails(body: unknown, version: string): VersionDetails {
  if (
    !isRecord(body) ||
    body.version !== version ||
    (body.publishedAt !== undefined && typeof body.publishedAt !== 'string') ||
    !stringMap(body.dependencies) ||
    !stringMap(body.peerDependencies) ||
    !stringMap(body.optionalDependencies) ||
    (body.service !== undefined &&
      (!isRecord(body.service) ||
        (body.service.required !== undefined &&
          (!Array.isArray(body.service.required) ||
            !body.service.required.every((item: unknown) => typeof item === 'string'))) ||
        (body.service.provides !== undefined &&
          (!Array.isArray(body.service.provides) ||
            !body.service.provides.every((item: unknown) => typeof item === 'string'))) ||
        (body.service.optional !== undefined &&
          (!Array.isArray(body.service.optional) ||
            !body.service.optional.every((item: unknown) => typeof item === 'string')))))
  )
    throw new Error(tr('marketMalformed'));
  return body as unknown as VersionDetails;
}

function DetailList({ label, items }: { label: string; items: Record<string, string> | string[] }) {
  const entries = Array.isArray(items) ? items.map(item => [item, ''] as const) : Object.entries(items);
  if (entries.length === 0) return null;
  return (
    <section className="market-version-section">
      <h3>{label}</h3>
      <dl>
        {entries.map(([name, range]) => (
          <div key={name}>
            <dt>{name}</dt>
            {range && <dd>{range}</dd>}
          </div>
        ))}
      </dl>
    </section>
  );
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
  const [installedVersion, setInstalledVersion] = useState('');
  const [chosen, setChosen] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [details, setDetails] = useState<VersionDetails>();
  const [detailsError, setDetailsError] = useState('');
  const [detailsLoading, setDetailsLoading] = useState(false);
  useEffect(() => {
    if (!pkg) return;
    const controller = new AbortController();
    setVersions([]);
    setInstalledVersion('');
    setChosen('');
    setError('');
    setLoading(true);
    getJson(`/api/marketplace/versions?${new URLSearchParams({ name: pkg.name })}`, controller.signal)
      .then(body => {
        if (controller.signal.aborted) return;
        if (!isRecord(body) || !Array.isArray(body.versions)) throw new Error(tr('marketMalformed'));
        const rows = body.versions.filter(
          (row): row is VersionRow =>
            isRecord(row) &&
            typeof row.version === 'string' &&
            (row.channel === 'stable' || row.channel === 'beta' || row.channel === 'alpha') &&
            typeof row.upgradable === 'boolean',
        );
        setVersions(rows);
        const installed = typeof body.installed === 'string' ? body.installed : '';
        setInstalledVersion(installed);
        setChosen(
          rows.find(row => row.version === installed)?.version ??
            rows.find(row => row.version === pkg.version)?.version ??
            rows.find(row => row.upgradable)?.version ??
            rows[0]?.version ??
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
  useEffect(() => {
    if (!pkg || !chosen) return;
    const controller = new AbortController();
    setDetails(undefined);
    setDetailsError('');
    setDetailsLoading(true);
    getJson(`/api/marketplace/versions?${new URLSearchParams({ name: pkg.name, version: chosen })}`, controller.signal)
      .then(body => {
        if (!controller.signal.aborted) setDetails(readDetails(body, chosen));
      })
      .catch(err => {
        if (!controller.signal.aborted) setDetailsError((err as Error).message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setDetailsLoading(false);
      });
    return () => controller.abort();
  }, [pkg, chosen]);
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
      {!error && loading && (
        <p className="market-dialog-loading" role="status">
          <LoaderCircle aria-hidden className="spin" />
          {tr('dependenciesLoading')}
        </p>
      )}
      {!error && !loading && versions.length === 0 && <p>{tr('marketNoVersions')}</p>}
      {versions.length > 0 && (
        <Select
          aria-label={tr('marketChooseVersion')}
          value={chosen}
          options={versions.map(row => ({
            value: row.version,
            label: partsText([
              row.version,
              row.channel,
              row.version === installedVersion
                ? tr('marketInstalledVersion')
                : !row.upgradable && tr('marketNoDowngrade'),
            ]),
          }))}
          onChange={setChosen}
        />
      )}
      {selected && (
        <div className="market-version-details" aria-live="polite">
          {detailsLoading && (
            <p className="market-dialog-loading" role="status">
              <LoaderCircle aria-hidden className="spin" />
              {tr('dependenciesLoading')}
            </p>
          )}
          {detailsError && <p role="alert">{detailsError}</p>}
          {details && (
            <>
              <section className="market-version-section">
                <h3>{tr('marketPublishedAt')}</h3>
                <p>
                  {details.publishedAt && Number.isFinite(Date.parse(details.publishedAt)) ? (
                    <time dateTime={details.publishedAt}>{fullTime(Date.parse(details.publishedAt))}</time>
                  ) : (
                    tr('marketPublishedUnknown')
                  )}
                </p>
              </section>
              <DetailList label={tr('marketDependencies')} items={details.dependencies} />
              <DetailList label={tr('marketPeerDependencies')} items={details.peerDependencies} />
              <DetailList label={tr('marketOptionalDependencies')} items={details.optionalDependencies} />
              <DetailList label={tr('marketRequires')} items={details.service?.required ?? []} />
              <DetailList label={tr('marketOptionalServices')} items={details.service?.optional ?? []} />
              <DetailList label={tr('marketProvides')} items={details.service?.provides ?? []} />
              {Object.keys(details.dependencies).length +
                Object.keys(details.peerDependencies).length +
                Object.keys(details.optionalDependencies).length ===
                0 && <p>{tr('marketNoDependencies')}</p>}
            </>
          )}
        </div>
      )}
    </Dialog>
  );
}
