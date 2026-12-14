import type { MarketplacePackage, MarketplaceUpdatesResponse, SystemComponent } from '@aalis/api-webui';
import { type TextRef, textClauses } from '@aalis/schema-i18n';
import { LoaderCircle, Package, RotateCw, TriangleAlert } from 'lucide-react';
import { useEffect, useId, useReducer, useRef, useState } from 'react';
import { Badge } from '../components/Badge';
import { Button } from '../components/Button';
import { Dialog } from '../components/Dialog';
import { EmptyState } from '../components/EmptyState';
import { FetchError, LogsLink } from '../components/FetchError';
import { IconButton } from '../components/IconButton';
import { Panel } from '../components/Panel';
import { Select } from '../components/Select';
import { useToast } from '../components/Toast';
import { compactNumber, listTime, lower, partsText } from '../format';
import { text, tr } from '../language';
import { isWebUrl } from '../media';
import { getJson, isRecord, messageOf, postJson, strings } from '../rest';
import { paths } from '../routes';
import { Main } from '../shell/Shell';
import { t } from '../texts';
import { changePackage, usePluginAction } from './action';
import { UninstallWarning } from './disclosure';
import { InstallDialog } from './InstallDialog';
import { labelOf, useHost, usePackageManager } from './list';
import { VersionDialog } from './VersionDialog';
import './Market.css';

// 市场按类型关键词检索插件、前端、契约、规范和工具库。服务端筛选市场包；需要合并本地系统组件时，客户端按包名去重后分页。
// 只有插件和前端可以装卸。「可更新」由服务端判定，装卸更新同一时刻只做一个。

/** 一行：检索出的包，或并进来的系统组件（类别另有内核与工具链） */
type MarketItem = Omit<MarketplacePackage, 'category'> & {
  category: MarketplacePackage['category'] | SystemComponent['kind'];
};
type Category = MarketItem['category'];
type Origin = NonNullable<MarketItem['origin']>;
type UpdateTarget = MarketplaceUpdatesResponse['targets'][number];

function parseAllUpdates(body: unknown): UpdateTarget[] {
  if (
    !isRecord(body) ||
    !Array.isArray(body.targets) ||
    !body.targets.every(
      item =>
        isRecord(item) &&
        typeof item.name === 'string' &&
        item.name.length > 0 &&
        typeof item.from === 'string' &&
        item.from.length > 0 &&
        typeof item.version === 'string' &&
        item.version.length > 0,
    ) ||
    new Set(body.targets.map(item => item.name)).size !== body.targets.length
  ) {
    throw new Error(tr('marketUpdatesIncomplete'));
  }
  return body.targets as UpdateTarget[];
}

/** 只有插件与前端界面是自己装的；其余随脚手架就位，或随依赖它的插件自动装卸 */
const INSTALLABLE: ReadonlySet<Category> = new Set(['plugin', 'interface']);

const KINDS = {
  plugin: t('plugins'),
  interface: t('marketKindInterface'),
  system: t('marketKindSystem'),
  all: t('all'),
};
type Kind = keyof typeof KINDS;
const PAGE_SIZE = 10;
const pageCountOf = (total: number) => Math.max(1, Math.ceil(total / PAGE_SIZE));

const STATES = { all: t('marketStateAll'), installed: t('installed'), available: t('marketStateAvailable') };
type State = keyof typeof STATES;

const PUBLISHERS = { all: t('marketAllPublishers'), official: t('official'), 'third-party': t('community') };
type Publisher = keyof typeof PUBLISHERS;

const choicesOf = (labels: Readonly<Record<string, TextRef>>) =>
  Object.entries(labels).map(([value, label]) => ({ value, label: text(label) }));

/** 非 registry 来源：市场无法更新，写明原因 */
const ORIGINS: Record<Exclude<Origin, 'registry'>, TextRef> = {
  workspace: t('originWorkspace'),
  link: t('originLink'),
  git: t('originGit'),
  alias: t('originAlias'),
  transitive: t('originTransitive'),
};

const CATEGORY_NAMES: Record<Exclude<Category, 'plugin'>, TextRef> = {
  interface: t('categoryInterface'),
  api: t('categoryApi'),
  schema: t('categorySchema'),
  util: t('categoryUtil'),
  core: t('categoryCore'),
  runtime: t('categoryRuntime'),
};

function optionalStrings(record: Record<string, unknown>, keys: string[]): boolean {
  return keys.every(key => record[key] === undefined || typeof record[key] === 'string');
}

function validOrigin(origin: unknown): boolean {
  return origin === 'registry' || (typeof origin === 'string' && Object.hasOwn(ORIGINS, origin));
}

/** GET /api/marketplace 的回应；「开始使用」也用它。缺少 provides 时，按没有声明提供服务处理 */
export function parseMarket(body: unknown): { packages: MarketplacePackage[]; warning?: string; total: number } {
  if (
    !isRecord(body) ||
    !Array.isArray(body.packages) ||
    !body.packages.every(
      pkg =>
        isRecord(pkg) &&
        typeof pkg.name === 'string' &&
        typeof pkg.version === 'string' &&
        typeof pkg.description === 'string' &&
        typeof pkg.installed === 'boolean' &&
        typeof pkg.official === 'boolean' &&
        typeof pkg.updatable === 'boolean' &&
        (pkg.category === 'plugin' ||
          (typeof pkg.category === 'string' && Object.hasOwn(CATEGORY_NAMES, pkg.category))) &&
        (pkg.origin === undefined || validOrigin(pkg.origin)) &&
        optionalStrings(pkg, ['displayName', 'author', 'resolved', 'license', 'updated']) &&
        (pkg.downloads === undefined || typeof pkg.downloads === 'number') &&
        (pkg.insecure === undefined || typeof pkg.insecure === 'boolean') &&
        (pkg.links === undefined ||
          (isRecord(pkg.links) && optionalStrings(pkg.links, ['homepage', 'repository', 'npm']))),
    )
  ) {
    throw new Error(tr('marketMalformed'));
  }
  return {
    packages: body.packages.map(pkg => ({ ...pkg, provides: strings(pkg.provides) })) as MarketplacePackage[],
    warning: typeof body.warning === 'string' ? body.warning : undefined,
    total: typeof body.total === 'number' ? body.total : body.packages.length,
  };
}

/** 本地已装的系统组件，并进检索结果（检索已有的不再加）；取不到时只少这一部分，写明原因 */
async function systemComponents(signal: AbortSignal): Promise<{ packages: MarketItem[]; warning?: string }> {
  try {
    const body = await getJson('/api/system-components', signal);
    if (
      !isRecord(body) ||
      !Array.isArray(body.components) ||
      !body.components.every(
        component =>
          isRecord(component) &&
          typeof component.name === 'string' &&
          typeof component.updatable === 'boolean' &&
          validOrigin(component.origin) &&
          typeof component.kind === 'string' &&
          Object.hasOwn(CATEGORY_NAMES, component.kind) &&
          optionalStrings(component, ['version', 'latest', 'description']),
      )
    )
      throw new Error(tr('marketMalformed'));
    const components = body.components as SystemComponent[];
    return {
      packages: components.map(component => ({
        name: component.name,
        description: component.description ?? '',
        version: component.latest ?? '',
        resolved: component.version,
        origin: component.origin,
        updatable: component.updatable,
        installed: true,
        official: component.name.startsWith('@aalis/'),
        category: component.kind,
        provides: [],
      })),
      warning: typeof body.warning === 'string' ? body.warning : undefined,
    };
  } catch (error) {
    if (signal.aborted) throw error;
    return { packages: [], warning: tr('systemComponentsFailed', { error: (error as Error).message }) };
  }
}

async function loadMarket(
  signal: AbortSignal,
  query: string,
  channel: string,
  page: number | undefined,
  kind: Kind,
  status: State,
  publisher: Publisher,
  fresh: boolean,
) {
  const [market, system] = await Promise.all([
    getJson(
      `/api/marketplace?${new URLSearchParams({ q: query, channel, ...(page !== undefined && { page: String(page) }), kind, status, ...(publisher === 'all' ? {} : { publisher }), ...(fresh ? { fresh: '1' } : {}) })}`,
      signal,
    ).then(parseMarket),
    page === undefined ? systemComponents(signal) : undefined,
  ]);
  const warnings = [market.warning, system?.warning].filter((text): text is string => text !== undefined);
  if (!system) return { packages: market.packages, warnings, total: market.total };

  const listed = new Set(market.packages.map(pkg => pkg.name));
  const terms = lower(query.trim()).split(/\s+/).filter(Boolean);
  const local = system.packages.filter(pkg => {
    if (listed.has(pkg.name) || (publisher !== 'all' && pkg.official !== (publisher === 'official'))) return false;
    const haystack = lower(`${pkg.name} ${pkg.description}`);
    return terms.every(term => haystack.includes(term));
  });
  const packages = [...market.packages, ...local];
  return { packages, warnings, total: packages.length };
}

/** 只认 http、https 的链接：检索结果原样透传，恶意包可以塞 javascript: 地址 */
const safeLink = (pkg: MarketItem) => {
  const link = pkg.links?.homepage ?? pkg.links?.repository ?? pkg.links?.npm;
  return link && isWebUrl(link) ? link : undefined;
};

export function Market() {
  const [version, reload] = useReducer((n: number) => n + 1, 0);
  const lastVersion = useRef(version);
  const [state, setState] = useState<{ packages?: MarketItem[]; warnings: string[]; error?: Error; total: number }>({
    warnings: [],
    total: 0,
  });
  const [loading, setLoading] = useState(true);
  const action = usePluginAction();
  const host = useHost();
  const packageManager = usePackageManager();
  const toast = useToast();
  const [query, setQuery] = useState('');
  const [channel, setChannel] = useState('stable');
  const [page, setPage] = useState(1);
  const [kind, setKind] = useState<Kind>('plugin');
  const [status, setStatus] = useState<State>('all');
  const [publisher, setPublisher] = useState<Publisher>('all');
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [updating, setUpdating] = useState(false);
  const busy = action.busy ?? (updating ? 'update' : undefined);
  const [installing, setInstalling] = useState<MarketItem>();
  const [installChannel, setInstallChannel] = useState('stable');
  const [detail, setDetail] = useState<MarketItem>();
  /** 卸载确认框开着时是要卸的包与框里的选择 */
  const [uninstalling, setUninstalling] = useState<{ pkg: MarketItem; removeConfig: boolean }>();
  const [update, setUpdate] = useState<{ ok: boolean; message: string; conflicts: string[] }>();
  const [allPreview, setAllPreview] = useState<{ channel: string; targets?: UpdateTarget[]; error?: string }>();
  const previewRequest = useRef<AbortController | null>(null);
  const submitting = useRef(false);
  useEffect(() => () => previewRequest.current?.abort(), []);
  const searchId = useId();

  // 需要合并本地组件时整份取回，翻页只切换本地切片。
  const serverPage = (kind === 'system' || kind === 'all') && status !== 'available' ? undefined : page;
  // version 是刷新的次数，变了就重取
  useEffect(() => {
    const controller = new AbortController();
    const fresh = lastVersion.current !== version;
    setLoading(true);
    const timer = setTimeout(
      () => {
        lastVersion.current = version;
        loadMarket(controller.signal, query, channel, serverPage, kind, status, publisher, fresh).then(
          ({ packages, warnings, total }) => {
            if (controller.signal.aborted) return;
            const last = pageCountOf(total);
            if (page > last) {
              changePage(last);
              if (serverPage !== undefined) return;
            }
            setState({ packages, warnings, total });
            setLoading(false);
          },
          (error: Error) => {
            if (controller.signal.aborted) return;
            setState(current => ({ ...current, error }));
            setLoading(false);
          },
        );
      },
      query ? 500 : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [version, query, channel, serverPage, kind, status, publisher]);

  const packages = state.packages ?? [];
  const shown = serverPage === undefined ? packages.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE) : packages;
  const searching = query.trim() !== '';
  const hasFilters = searching || publisher !== 'all' || kind !== 'all' || status !== 'all';
  const updatable = state.error ? [] : shown.filter(pkg => pkg.updatable);
  const chosen = updatable.filter(pkg => selected.has(pkg.name));
  const pageCount = pageCountOf(state.total);
  const changePage = (next: number) => {
    setSelected(new Set());
    setPage(next);
  };

  // 卸载成功后关闭确认框并刷新市场
  const uninstall = ({ pkg, removeConfig }: NonNullable<typeof uninstalling>) =>
    action.run(
      `uninstall:${pkg.name}`,
      tr('uninstallPackage', { name: pkg.name }),
      () => changePackage('uninstall', { name: pkg.name, removeConfig }),
      reply => {
        setUninstalling(undefined);
        reload();
        toast({ kind: 'success', text: messageOf(reply) ?? tr('uninstalled', { name: pkg.name }) });
      },
      packageManager,
    );

  // 更新的结果写在更新条上：没过预检时逐条列出冲突。要重启时页面随管理连接重连重新加载；不用重启（原地换上了新代码，或宿主
  // 不能自己重启）时重取列表，更新过的不再列成可更新，回执留着
  const applyUpdates = async (targets: { name: string; version: string }[], selectedChannel = channel) => {
    if (submitting.current) return;
    submitting.current = true;
    setUpdating(true);
    setUpdate(undefined);
    try {
      const reply = await postJson('/api/marketplace/update', {
        channel: selectedChannel,
        targets,
      });
      const body = isRecord(reply) ? reply : {};
      const ok = body.ok === true;
      setUpdate({
        ok,
        message: typeof body.message === 'string' ? body.message : tr(ok ? 'updateSubmitted' : 'updateFailed'),
        conflicts: strings(body.conflicts),
      });
      if (ok && body.restarting !== true) reload();
    } catch (err) {
      setUpdate({ ok: false, message: (err as Error).message, conflicts: [] });
    } finally {
      submitting.current = false;
      setUpdating(false);
    }
  };

  const closeAllPreview = () => {
    previewRequest.current?.abort();
    setAllPreview(undefined);
  };
  const previewAll = () => {
    previewRequest.current?.abort();
    const controller = new AbortController();
    previewRequest.current = controller;
    setAllPreview({ channel });
    void (async () => {
      try {
        const targets = parseAllUpdates(
          await getJson(`/api/marketplace/updates?${new URLSearchParams({ channel })}`, controller.signal),
        );
        if (!controller.signal.aborted) setAllPreview({ channel, targets });
      } catch (error) {
        if (!controller.signal.aborted) setAllPreview({ channel, error: (error as Error).message });
      }
    })();
  };

  return (
    <Main>
      <Panel
        title={tr('market')}
        back={paths.plugins}
        actions={<IconButton icon={RotateCw} label={tr('refresh')} disabled={loading} onClick={reload} />}
        banner={state.warnings.length > 0 ? text(textClauses(state.warnings)) : undefined}
      >
        <div className="page-screen market">
          <div className="market-filters">
            <label htmlFor={searchId} className="visually-hidden">
              {tr('search')}
            </label>
            <input
              id={searchId}
              type="search"
              value={query}
              placeholder={tr('marketSearchPlaceholder')}
              onChange={event => {
                setQuery(event.target.value);
                changePage(1);
              }}
            />
            <Select
              aria-label={tr('marketChannel')}
              value={channel}
              options={[
                { value: 'stable', label: tr('marketStable') },
                { value: 'beta', label: tr('marketBeta') },
                { value: 'prerelease', label: tr('marketPrerelease') },
              ]}
              onChange={value => {
                closeAllPreview();
                setChannel(value);
                changePage(1);
              }}
            />
            <Select
              aria-label={tr('type')}
              value={kind}
              options={choicesOf(KINDS)}
              onChange={value => {
                setKind(value as Kind);
                changePage(1);
              }}
            />
            <Select
              aria-label={tr('marketPublisher')}
              value={publisher}
              options={choicesOf(PUBLISHERS)}
              onChange={value => {
                setPublisher(value as Publisher);
                changePage(1);
              }}
            />
            <Select
              aria-label={tr('status')}
              value={status}
              options={choicesOf(STATES)}
              onChange={value => {
                setStatus(value as State);
                changePage(1);
              }}
            />
          </div>
          <div className="market-updates">
            <Button variant="text" disabled={busy !== undefined} onClick={previewAll}>
              {tr('marketUpdateAll')}
            </Button>
            {updatable.length > 0 && (
              <>
                <p className="market-updates-text">
                  {tr('marketUpdatable', { updatable: updatable.length, chosen: chosen.length })}
                </p>
                <Button
                  variant="text"
                  disabled={busy !== undefined || loading}
                  onClick={() => setSelected(new Set(updatable.map(pkg => pkg.name)))}
                >
                  {tr('selectAll')}
                </Button>
                <Button
                  variant="primary"
                  busy={busy === 'update'}
                  disabled={chosen.length === 0 || busy !== undefined || loading}
                  onClick={() => void applyUpdates(chosen.map(pkg => ({ name: pkg.name, version: pkg.version })))}
                >
                  {tr('updateSelected', { count: chosen.length })}
                </Button>
                <p className="market-updates-note">
                  {tr(
                    chosen.some(pkg => pkg.category === 'core' || pkg.category === 'runtime')
                      ? 'marketUpdateCoreNote'
                      : 'marketUpdateNote',
                  )}
                </p>
              </>
            )}
            {update && (
              <div
                className="market-updates-result"
                role={update.ok ? 'status' : 'alert'}
                data-ok={update.ok || undefined}
              >
                <p>{update.message}</p>
                {!update.ok && packageManager && <LogsLink source={packageManager} />}
                {update.conflicts.length > 0 && (
                  <ul>
                    {update.conflicts.map(conflict => (
                      <li key={conflict}>{conflict}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
          <div className="market-results">
            {loading && (
              <div className="market-results-loading" role="status" aria-label={tr('loading')}>
                <LoaderCircle aria-hidden className="spin" />
              </div>
            )}
            <div inert={loading}>
              {state.error && !loading ? (
                <FetchError what={tr('market')} error={state.error} retry={reload} source={host} />
              ) : (
                state.packages &&
                (shown.length === 0 ? (
                  <EmptyState
                    title={tr(hasFilters ? 'marketNoMatch' : 'marketEmpty')}
                    description={searching ? tr('marketSearchHint') : undefined}
                    action={
                      hasFilters && (
                        <Button
                          variant="text"
                          onClick={() => {
                            setQuery('');
                            changePage(1);
                            setKind('all');
                            setStatus('all');
                            setPublisher('all');
                          }}
                        >
                          {tr('clearFilters')}
                        </Button>
                      )
                    }
                  />
                ) : (
                  <ul className="market-list" aria-label={tr('packages')}>
                    {shown.map(pkg => (
                      <MarketEntry
                        key={pkg.name}
                        pkg={pkg}
                        busy={busy}
                        selected={selected.has(pkg.name)}
                        onSelect={on =>
                          setSelected(current => {
                            const next = new Set(current);
                            if (on) next.add(pkg.name);
                            else next.delete(pkg.name);
                            return next;
                          })
                        }
                        onAsk={install => {
                          if (install) {
                            setInstallChannel(channel);
                            setInstalling(pkg);
                          } else setUninstalling({ pkg, removeConfig: false });
                        }}
                        onDetail={() => setDetail({ ...pkg })}
                      />
                    ))}
                  </ul>
                ))
              )}
            </div>
          </div>
          {pageCount > 1 && (
            <nav className="market-pages" aria-label={tr('marketPages')}>
              <Button disabled={page <= 1 || loading} onClick={() => changePage(page - 1)}>
                {tr('marketPrevious')}
              </Button>
              <span aria-live="polite" aria-atomic="true">
                {tr('tablePage', { page, count: pageCount })}
              </span>
              <Button disabled={page >= pageCount || loading} onClick={() => changePage(page + 1)}>
                {tr('marketNext')}
              </Button>
            </nav>
          )}
        </div>
      </Panel>
      <InstallDialog
        pkg={installing}
        channel={installChannel}
        action={action}
        onClose={() => setInstalling(undefined)}
        onSettled={reload}
      />
      <Dialog
        open={allPreview !== undefined}
        title={tr('marketUpdateAll')}
        size="form"
        onClose={closeAllPreview}
        footer={
          allPreview && (
            <>
              <Button data-autofocus onClick={closeAllPreview}>
                {tr('cancel')}
              </Button>
              {allPreview.targets && allPreview.targets.length > 0 && (
                <Button
                  variant="primary"
                  busy={updating}
                  disabled={busy !== undefined}
                  onClick={() => {
                    if (!allPreview.targets) return;
                    const targets = allPreview.targets.map(({ name, version }) => ({ name, version }));
                    const selectedChannel = allPreview.channel;
                    closeAllPreview();
                    void applyUpdates(targets, selectedChannel);
                  }}
                >
                  {tr('marketConfirmUpdateAll')}
                </Button>
              )}
            </>
          )
        }
      >
        {allPreview &&
          (allPreview.error ? (
            <div role="alert">{allPreview.error}</div>
          ) : !allPreview.targets ? (
            <p role="status" className="market-dialog-loading">
              <LoaderCircle aria-hidden className="spin" />
              {tr('loading')}
            </p>
          ) : allPreview.targets.length === 0 ? (
            <p>{tr('marketNoUpdates')}</p>
          ) : (
            <>
              <p>
                {tr('marketUpdateAllSummary', {
                  count: allPreview.targets.length,
                  channel: tr(
                    allPreview.channel === 'stable'
                      ? 'marketStable'
                      : allPreview.channel === 'beta'
                        ? 'marketBeta'
                        : 'marketPrerelease',
                  ),
                })}
              </p>
              <ul className="market-update-all-list">
                {allPreview.targets.map(target => (
                  <li key={target.name}>
                    {target.name}: {target.from} → {target.version}
                  </li>
                ))}
              </ul>
              <p>
                {tr(
                  allPreview.targets.some(
                    target =>
                      target.name === '@aalis/core' || target.name === '@aalis/runtime' || target.name === '@aalis/cli',
                  )
                    ? 'marketUpdateCoreNote'
                    : 'marketUpdateNote',
                )}
              </p>
            </>
          ))}
      </Dialog>
      <VersionDialog
        pkg={detail}
        canChoose={!!detail && (detail.installed ? detail.origin === 'registry' : INSTALLABLE.has(detail.category))}
        busy={busy !== undefined}
        onClose={() => setDetail(undefined)}
        onChoose={(version, selectedChannel) => {
          if (!detail) return;
          if (!detail.installed) {
            setInstallChannel(selectedChannel);
            setInstalling({ ...detail, version });
            setDetail(undefined);
            return;
          }
          void applyUpdates([{ name: detail.name, version }], selectedChannel).finally(() =>
            setDetail(current => (current === detail ? undefined : current)),
          );
        }}
      />
      <Dialog
        open={uninstalling !== undefined}
        title={uninstalling ? tr('uninstallConfirm', { name: uninstalling.pkg.name }) : ''}
        size="form"
        onClose={() => setUninstalling(undefined)}
        footer={
          uninstalling && (
            <>
              <Button data-autofocus onClick={() => setUninstalling(undefined)}>
                {tr('cancel')}
              </Button>
              <Button variant="primary" danger busy={busy !== undefined} onClick={() => void uninstall(uninstalling)}>
                {tr('uninstall')}
              </Button>
            </>
          )
        }
      >
        {uninstalling && (
          <UninstallWarning
            name={uninstalling.pkg.name}
            removeConfig={uninstalling.removeConfig}
            onRemoveConfig={removeConfig => setUninstalling({ ...uninstalling, removeConfig })}
          />
        )}
      </Dialog>
    </Main>
  );
}

interface MarketEntryProps {
  pkg: MarketItem;
  busy?: string;
  selected: boolean;
  onSelect(selected: boolean): void;
  onAsk(install: boolean): void;
  onDetail(): void;
}

function MarketEntry({ pkg, busy, selected, onSelect, onAsk, onDetail }: MarketEntryProps) {
  const link = safeLink(pkg);
  const title = labelOf(pkg);
  const shownVersion = pkg.installed ? pkg.resolved : pkg.version;
  // 更新时间是安装源原样给的串，认不出时不写
  const updated = Date.parse(pkg.updated ?? '');
  const meta = [
    pkg.author,
    pkg.downloads !== undefined && tr('downloadsPerMonth', { count: compactNumber(pkg.downloads) }),
    Number.isFinite(updated) && tr('updatedAt', { time: listTime(updated) }),
    pkg.license,
  ].filter(Boolean);
  return (
    <li className="market-entry">
      <Package aria-hidden className="market-entry-icon" />
      <div className="market-entry-body">
        <p className="market-entry-title">
          {link ? (
            <a href={link} target="_blank" rel="noopener noreferrer">
              {title}
            </a>
          ) : (
            <span>{title}</span>
          )}
          <span className="market-entry-version">{shownVersion ? `v${shownVersion}` : tr('versionUnknown')}</span>
          <Badge>{tr(pkg.official ? 'official' : 'community')}</Badge>
          {pkg.category !== 'plugin' && <Badge>{text(CATEGORY_NAMES[pkg.category])}</Badge>}
          {pkg.installed && <Badge>{tr('installed')}</Badge>}
          {pkg.installed && pkg.origin && pkg.origin !== 'registry' && <Badge>{text(ORIGINS[pkg.origin])}</Badge>}
        </p>
        {pkg.insecure && (
          <p className="market-entry-warning">
            <TriangleAlert aria-hidden />
            {tr('marketInsecure')}
          </p>
        )}
        {pkg.description && <p className="market-entry-description">{pkg.description}</p>}
        {pkg.provides.length > 0 && (
          <p className="market-entry-meta">{tr('providesList', { services: pkg.provides })}</p>
        )}
        {meta.length > 0 && <p className="market-entry-meta">{partsText(meta)}</p>}
        <div className="market-entry-actions">
          <Button variant="text" onClick={onDetail}>
            {tr('marketDetails')}
          </Button>
          {pkg.updatable && (
            <label className="field-check">
              <input
                type="checkbox"
                checked={selected}
                disabled={busy !== undefined}
                onChange={event => onSelect(event.target.checked)}
              />
              {tr('updateTo', { version: pkg.version })}
            </label>
          )}
          {!INSTALLABLE.has(pkg.category) ? (
            <span className="market-entry-meta">{tr('managedByDependencies')}</span>
          ) : pkg.installed ? (
            <Button variant="text" danger disabled={busy !== undefined} onClick={() => onAsk(false)}>
              {tr('uninstall')}
            </Button>
          ) : (
            <Button disabled={busy !== undefined || !pkg.version} onClick={() => onAsk(true)}>
              {tr('install')}
            </Button>
          )}
        </div>
      </div>
    </li>
  );
}
