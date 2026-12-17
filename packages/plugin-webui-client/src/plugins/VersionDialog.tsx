import type { MarketplacePackage, PackageRequest, WebuiRestResponse } from '@aalis/api-webui';
import type { TextRef } from '@aalis/schema-i18n';
import { LoaderCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button } from '../components/Button';
import { Dialog } from '../components/Dialog';
import { Select } from '../components/Select';
import { fullTime, partsText } from '../format';
import { text, tr } from '../language';
import { getJson, isRecord } from '../rest';
import { t } from '../texts';

type Versions = WebuiRestResponse<'GET /api/marketplace/versions'>;
type VersionRow = Extract<Versions, { versions: unknown }>['versions'][number];
type Details = Extract<Versions, { version: string }>;
type VersionDetails = Omit<Details, 'version' | 'service'> & { service?: Partial<Details['service']> };

/** 版本下拉里每一版后面写的成熟度 */
const MATURITY: Record<VersionRow['channel'], TextRef> = {
  stable: t('marketMaturityStable'),
  rc: t('marketMaturityRc'),
  beta: t('marketMaturityBeta'),
  alpha: t('marketMaturityAlpha'),
  other: t('marketMaturityOther'),
};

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
        ![body.service.required, body.service.provides, body.service.optional].every(
          value => value === undefined || (Array.isArray(value) && value.every(item => typeof item === 'string')),
        )))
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
  channel,
  busy,
  canChoose,
  onClose,
  onChoose,
}: {
  pkg?: Pick<MarketplacePackage, 'name' | 'version' | 'installed'>;
  /** 市场所选的档：版本表只列这一档收的版本，选中的按这一档装或更新 */
  channel: NonNullable<PackageRequest['channel']>;
  busy: boolean;
  canChoose: boolean;
  onClose(): void;
  onChoose(version: string): void;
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
    setChosen('');
    if (!pkg) return;
    const controller = new AbortController();
    setVersions([]);
    setInstalledVersion('');
    setError('');
    setLoading(true);
    getJson(`/api/marketplace/versions?${new URLSearchParams({ name: pkg.name, channel })}`, controller.signal)
      .then(body => {
        if (controller.signal.aborted) return;
        if (!isRecord(body) || !Array.isArray(body.versions)) throw new Error(tr('marketMalformed'));
        const rows = body.versions.filter(
          (row): row is VersionRow =>
            isRecord(row) &&
            typeof row.version === 'string' &&
            (row.channel === 'stable' ||
              row.channel === 'rc' ||
              row.channel === 'beta' ||
              row.channel === 'alpha' ||
              row.channel === 'other') &&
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
  }, [pkg, channel]);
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
  const selected = pkg && versions.find(row => row.version === chosen);
  const published = Date.parse(details?.publishedAt ?? '');
  const spinner = (
    <p className="market-dialog-loading" role="status">
      <LoaderCircle aria-hidden className="spin" />
      {tr('dependenciesLoading')}
    </p>
  );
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
              disabled={!canChoose || !selected?.upgradable || busy}
              onClick={() => selected && onChoose(selected.version)}
            >
              {tr(pkg.installed ? 'marketUpdateVersion' : 'install')}
            </Button>
          </>
        )
      }
    >
      {error && <p role="alert">{error}</p>}
      {!error && loading && spinner}
      {!error && !loading && versions.length === 0 && <p>{tr('marketNoVersions')}</p>}
      {pkg && versions.length > 0 && (
        <Select
          aria-label={tr('marketChooseVersion')}
          value={chosen}
          options={versions.map(row => ({
            value: row.version,
            label: partsText([
              row.version,
              text(MATURITY[row.channel]),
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
          {detailsLoading && spinner}
          {detailsError && <p role="alert">{detailsError}</p>}
          {details && (
            <>
              <section className="market-version-section">
                <h3>{tr('marketPublishedAt')}</h3>
                <p>
                  {Number.isFinite(published) ? (
                    <time dateTime={details.publishedAt}>{fullTime(published)}</time>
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
