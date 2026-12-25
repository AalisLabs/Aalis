import type { MarketplacePackage, PackageRequest, WebuiRestResponse } from '@aalis/api-webui';
import type { TextRef } from '@aalis/schema-i18n';
import { LoaderCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button } from '../components/Button';
import { Dialog } from '../components/Dialog';
import { Select } from '../components/Select';
import { fullTime, partsText } from '../format';
import { text, tr } from '../language';
import { getJson } from '../rest';
import { t } from '../texts';

/** 给了 version 时回那一版的详情，没给时回版本表 */
type Reply = WebuiRestResponse<'GET /api/marketplace/versions'>;
type Versions = Extract<Reply, { versions: unknown }>;
type VersionRow = Versions['versions'][number];
type Details = Extract<Reply, { version: string }>;
/** 版本下拉里每一版后面写的成熟度 */
const MATURITY: Record<VersionRow['maturity'], TextRef> = {
  stable: t('marketMaturityStable'),
  rc: t('marketMaturityRc'),
  beta: t('marketMaturityBeta'),
  alpha: t('marketMaturityAlpha'),
  other: t('marketMaturityOther'),
};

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
  const [details, setDetails] = useState<Details>();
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
    getJson<'GET /api/marketplace/versions'>(
      `/api/marketplace/versions?${new URLSearchParams({ name: pkg.name, channel })}`,
      controller.signal,
    )
      .then(body => {
        if (controller.signal.aborted) return;
        const { versions: rows, installed = '' } = body as Versions;
        setVersions(rows);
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
    getJson<'GET /api/marketplace/versions'>(
      `/api/marketplace/versions?${new URLSearchParams({ name: pkg.name, version: chosen })}`,
      controller.signal,
    )
      .then(body => {
        if (!controller.signal.aborted) setDetails(body as Details);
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
              text(MATURITY[row.maturity]),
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
