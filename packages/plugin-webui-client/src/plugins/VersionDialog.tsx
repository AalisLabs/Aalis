import type { MarketplacePackage, PackageRequest, WebuiRestResponse } from '@aalis/api-webui';
import type { TextRef } from '@aalis/schema-i18n';
import { LoaderCircle } from 'lucide-react';
import { useState } from 'react';
import { Button } from '../components/Button';
import { Dialog } from '../components/Dialog';
import { Select } from '../components/Select';
import { Tabs } from '../components/Tabs';
import { fullTime, partsText } from '../format';
import { text, tr } from '../language';
import { useJson } from '../rest';
import { t } from '../texts';
import { Readme, useReadme } from './Readme';

type VersionRow = WebuiRestResponse<'GET /api/marketplace/versions'>['versions'][number];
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
  pkg: Pick<MarketplacePackage, 'name' | 'version' | 'installed'>;
  /** 市场所选的档：版本表只列这一档收的版本，选中的按这一档装或更新 */
  channel: NonNullable<PackageRequest['channel']>;
  busy: boolean;
  canChoose: boolean;
  onClose(): void;
  onChoose(version: string): void;
}) {
  const { value, error } = useJson<'GET /api/marketplace/versions'>(
    `/api/marketplace/versions?${new URLSearchParams({ name: pkg.name, channel })}`,
    0,
  );
  const [picked, setPicked] = useState<string>();
  const { versions = [], installed } = value ?? {};
  // 没选过时：装着的那一版，再是卡片上的，再是能升到的头一个
  const row = (version?: string) => versions.find(each => each.version === version);
  const selected =
    row(picked) ?? row(installed) ?? row(pkg.version) ?? versions.find(each => each.upgradable) ?? versions[0];
  const published = Date.parse(selected?.publishedAt ?? '');
  const [tab, setTab] = useState('readme');
  // 两个标签页的内容都在这里取：来回切换时不重取
  const readme = useReadme(selected && { name: pkg.name, version: selected.version });
  return (
    <Dialog
      open
      title={tr('marketVersionsFor', { name: pkg.name })}
      size="read"
      onClose={onClose}
      footer={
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
      }
    >
      {error && <p role="alert">{error.message}</p>}
      {!error && !value && (
        <p className="market-dialog-loading" role="status">
          <LoaderCircle aria-hidden className="spin" />
          {tr('dependenciesLoading')}
        </p>
      )}
      {value && versions.length === 0 && <p>{tr('marketNoVersions')}</p>}
      {selected && (
        <Select
          aria-label={tr('marketChooseVersion')}
          value={selected.version}
          options={versions.map(row => ({
            value: row.version,
            label: partsText([
              row.version,
              text(MATURITY[row.maturity]),
              row.version === installed ? tr('marketInstalledVersion') : !row.upgradable && tr('marketNoDowngrade'),
            ]),
          }))}
          onChange={setPicked}
        />
      )}
      {selected && (
        <Tabs
          label={tr('marketDetails')}
          items={[
            { key: 'readme', title: tr('readme') },
            { key: 'version', title: tr('marketVersionTab') },
          ]}
          value={tab}
          onChange={setTab}
        >
          <div className="market-version-pane">
            {tab === 'readme' ? (
              <Readme readme={readme} level={3} />
            ) : (
              <div className="market-version-details" aria-live="polite">
                <section className="market-version-section">
                  <h3>{tr('marketPublishedAt')}</h3>
                  <p>
                    {Number.isFinite(published) ? (
                      <time dateTime={selected.publishedAt}>{fullTime(published)}</time>
                    ) : (
                      tr('marketPublishedUnknown')
                    )}
                  </p>
                </section>
                <DetailList label={tr('marketDependencies')} items={selected.dependencies} />
                <DetailList label={tr('marketPeerDependencies')} items={selected.peerDependencies} />
                <DetailList label={tr('marketOptionalDependencies')} items={selected.optionalDependencies} />
                <DetailList label={tr('marketRequires')} items={selected.service?.required ?? []} />
                <DetailList label={tr('marketOptionalServices')} items={selected.service?.optional ?? []} />
                <DetailList label={tr('marketProvides')} items={selected.service?.provides ?? []} />
                {Object.keys(selected.dependencies).length +
                  Object.keys(selected.peerDependencies).length +
                  Object.keys(selected.optionalDependencies).length ===
                  0 && <p>{tr('marketNoDependencies')}</p>}
              </div>
            )}
          </div>
        </Tabs>
      )}
    </Dialog>
  );
}
