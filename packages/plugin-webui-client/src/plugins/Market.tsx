import type { MarketplacePackage, WebuiRestResponse } from '@aalis/api-webui';
import type { TextRef } from '@aalis/schema-i18n';
import { LoaderCircle, Package, RotateCw, TriangleAlert } from 'lucide-react';
import { useEffect, useId, useImperativeHandle, useRef, useState } from 'react';
import { Badge } from '../components/Badge';
import { Button } from '../components/Button';
import { Dialog } from '../components/Dialog';
import { EmptyState } from '../components/EmptyState';
import { FetchError, LogsLink } from '../components/FetchError';
import { IconButton } from '../components/IconButton';
import { Panel } from '../components/Panel';
import { Select } from '../components/Select';
import { useToast } from '../components/Toast';
import { useConnection } from '../connection';
import { compactNumber, listTime, partsText } from '../format';
import { text, tr } from '../language';
import { isWebUrl } from '../media';
import { getJson, postJson, useJson } from '../rest';
import { paths } from '../routes';
import { Main } from '../shell/Shell';
import { t } from '../texts';
import { changePackage, usePluginAction } from './action';
import { UninstallDialog } from './disclosure';
import { InstallDialog } from './InstallDialog';
import { labelOf, type UpdateResult, useHost, usePackageManager, usePlugins } from './list';
import { VersionDialog } from './VersionDialog';
import './Market.css';

// 市场按类型关键词检索插件、客户端、契约、规范和工具库，本地装着的系统组件一并列出；筛选、搜索与分页都由服务端做。
// 只有插件和客户端可以装卸。「可更新」由服务端判定，装卸更新同一时刻只做一个。

type Category = MarketplacePackage['category'];
type Origin = NonNullable<MarketplacePackage['origin']>;

/** 只有插件与客户端是自己装的；其余随脚手架就位，或随依赖它的插件自动装卸 */
const INSTALLABLE: ReadonlySet<Category> = new Set(['plugin', 'interface']);

const KINDS = {
  plugin: t('plugins'),
  interface: t('marketKindInterface'),
  system: t('marketKindSystem'),
  all: t('all'),
};
type Kind = keyof typeof KINDS;
const PAGE_SIZE = 10;
const versionsOf = (packages: readonly MarketplacePackage[]) => new Map(packages.map(pkg => [pkg.name, pkg.version]));
const pageCountOf = (total = 0) => Math.max(1, Math.ceil(total / PAGE_SIZE));

const CHANNELS = { stable: t('marketStable'), beta: t('marketBeta'), prerelease: t('marketPrerelease') };
type Channel = keyof typeof CHANNELS;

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

/** 「更新所选」与「更新全部」确认时的说明：选了内核或工具链时写明整个应用重启 */
const updateNote = (targets: readonly { category: Category }[]) =>
  tr(
    targets.some(target => target.category === 'core' || target.category === 'runtime')
      ? 'marketUpdateCoreNote'
      : 'marketUpdateNote',
  );

/** 只认 http、https 的链接：检索结果原样透传，恶意包可以塞 javascript: 地址 */
const safeLink = (pkg: MarketplacePackage) => {
  const link = pkg.links?.homepage ?? pkg.links?.repository ?? pkg.links?.npm;
  return link && isWebUrl(link) ? link : undefined;
};

export function Market() {
  const { version, reload, updating, setUpdating, report: receiver } = usePlugins().market;
  const lastVersion = useRef(version);
  const [state, setState] = useState<{ found?: WebuiRestResponse<'GET /api/marketplace'>; error?: Error }>({});
  const [loading, setLoading] = useState(true);
  const action = usePluginAction(undefined, true);
  const host = useHost();
  const packageManager = usePackageManager();
  const toast = useToast();
  const [query, setQuery] = useState('');
  const [channel, setChannel] = useState<Channel>('stable');
  const [page, setPage] = useState(1);
  const [kind, setKind] = useState<Kind>('plugin');
  const [status, setStatus] = useState<State>('all');
  const [publisher, setPublisher] = useState<Publisher>('all');
  const [selected, setSelected] = useState<ReadonlyMap<string, string>>(() => new Map());
  const { serverClosed, waitForRestart } = useConnection();
  const acting = action.busy !== undefined;
  const busy = acting || updating || serverClosed;
  const [installing, setInstalling] = useState<MarketplacePackage>();
  const [detail, setDetail] = useState<MarketplacePackage>();
  const [uninstalling, setUninstalling] = useState<string>();
  const [update, setUpdate] = useState<UpdateResult>();
  useImperativeHandle(receiver, () => setUpdate, []);
  /** 「更新全部」的预览：打开时取，每次打开都重取 */
  const [previewing, setPreviewing] = useState(false);
  const preview = useJson<'GET /api/marketplace/updates'>(
    previewing ? `/api/marketplace/updates?${new URLSearchParams({ channel })}` : undefined,
    previewing,
  );
  const targets = preview.pending || preview.error ? undefined : preview.value?.targets;
  const submitting = useRef(false);
  const searchId = useId();

  // version 是刷新的次数，变了就重取
  useEffect(() => {
    const controller = new AbortController();
    const fresh = lastVersion.current !== version;
    setLoading(true);
    const timer = setTimeout(
      () => {
        lastVersion.current = version;
        const params = new URLSearchParams({ q: query, channel, page: String(page), kind, status });
        if (publisher !== 'all') params.set('publisher', publisher);
        if (fresh) params.set('fresh', '1');
        getJson<'GET /api/marketplace'>(`/api/marketplace?${params}`, controller.signal).then(
          found => {
            if (controller.signal.aborted) return;
            const last = pageCountOf(found.total);
            if (page > last) return changePage(last);
            setSelected(current => {
              if (!current.size) return current;
              return versionsOf(found.packages.filter(pkg => pkg.updatable && current.get(pkg.name) === pkg.version));
            });
            setState({ found });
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
  }, [version, query, channel, page, kind, status, publisher]);

  const shown = state.found?.packages ?? [];
  const searching = query.trim() !== '';
  const hasFilters = searching || publisher !== 'all' || kind !== 'all' || status !== 'all';
  const updatable = state.error ? [] : shown.filter(pkg => pkg.updatable);
  const chosen = updatable.filter(pkg => selected.has(pkg.name));
  const pageCount = pageCountOf(state.found?.total);
  const changePage = (next: number) => {
    setSelected(new Map());
    setPage(next);
  };

  // 卸载成功后关闭确认框并刷新市场
  const uninstall = (name: string, removeConfig: boolean) =>
    action.run(
      `uninstall:${name}`,
      tr('uninstallPackage', { name }),
      () => changePackage('uninstall', { name, removeConfig }),
      reply => {
        setUninstalling(undefined);
        reload();
        toast({ kind: 'success', text: reply.message });
      },
      packageManager,
    );

  // 更新的结果写在更新条上：没过预检时逐条列出冲突。要重启时页面随管理连接重连重新加载；不用重启（原地换上了新代码，或宿主
  // 不能自己重启）时重取列表，更新过的不再列成可更新，回执留着
  const applyUpdates = async (targets: { name: string; version: string }[]) => {
    if (submitting.current) return;
    const report = (result: UpdateResult) => {
      if (receiver.current) receiver.current(result);
      else if (!result.ok)
        toast({ kind: 'danger', text: partsText([result.message, ...result.conflicts]), source: packageManager });
    };
    submitting.current = true;
    setUpdating(true);
    setUpdate(undefined);
    try {
      const {
        ok,
        message,
        conflicts = [],
        restarting,
      } = await postJson<'POST /api/marketplace/update'>('/api/marketplace/update', {
        channel,
        targets: targets.map(({ name, version }) => ({ name, version })),
      });
      report({ ok, message, conflicts });
      if (restarting) waitForRestart();
      else if (ok) reload();
    } catch (err) {
      report({ ok: false, message: (err as Error).message, conflicts: [] });
    } finally {
      submitting.current = false;
      setUpdating(false);
    }
  };

  const closePreview = () => setPreviewing(false);

  return (
    <Main>
      <Panel
        title={tr('market')}
        back={paths.plugins}
        actions={<IconButton icon={RotateCw} label={tr('refresh')} disabled={loading} onClick={reload} />}
        banner={state.found?.warning}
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
              options={choicesOf(CHANNELS)}
              onChange={value => {
                closePreview();
                setChannel(value as Channel);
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
            <Button variant="text" disabled={busy} onClick={() => setPreviewing(true)}>
              {tr('marketUpdateAll')}
            </Button>
            {updatable.length > 0 && (
              <>
                <p className="market-updates-text">
                  {tr('marketUpdatable', { updatable: updatable.length, chosen: chosen.length })}
                </p>
                <Button variant="text" disabled={busy || loading} onClick={() => setSelected(versionsOf(updatable))}>
                  {tr('selectAll')}
                </Button>
                <Button
                  variant="primary"
                  busy={busy && !acting}
                  disabled={chosen.length === 0 || busy || loading}
                  onClick={() => void applyUpdates(chosen)}
                >
                  {tr('updateSelected', { count: chosen.length })}
                </Button>
                <p className="market-updates-note">{updateNote(chosen)}</p>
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
                state.found &&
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
                            const next = new Map(current);
                            if (on) next.set(pkg.name, pkg.version);
                            else next.delete(pkg.name);
                            return next;
                          })
                        }
                        onAsk={install => {
                          if (install) setInstalling(pkg);
                          else setUninstalling(pkg.name);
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
        channel={channel}
        action={action}
        onClose={() => setInstalling(undefined)}
        onSettled={reload}
      />
      <Dialog
        open={previewing}
        title={tr('marketUpdateAll')}
        size="form"
        onClose={closePreview}
        footer={
          previewing && (
            <>
              <Button data-autofocus onClick={closePreview}>
                {tr('cancel')}
              </Button>
              {targets && targets.length > 0 && (
                <Button
                  variant="primary"
                  busy={updating}
                  disabled={busy}
                  onClick={() => {
                    closePreview();
                    void applyUpdates(targets);
                  }}
                >
                  {tr('marketConfirmUpdateAll')}
                </Button>
              )}
            </>
          )
        }
      >
        {previewing &&
          (preview.error && !preview.pending ? (
            <div role="alert">{preview.error.message}</div>
          ) : !targets ? (
            <p role="status" className="market-dialog-loading">
              <LoaderCircle aria-hidden className="spin" />
              {tr('loading')}
            </p>
          ) : targets.length === 0 ? (
            <p>{tr('marketNoUpdates')}</p>
          ) : (
            <>
              <p>
                {tr('marketUpdateAllSummary', {
                  count: targets.length,
                  channel: text(CHANNELS[channel]),
                })}
              </p>
              <ul className="market-update-all-list">
                {targets.map(target => (
                  <li key={target.name}>
                    {target.name}: {target.from} → {target.version}
                  </li>
                ))}
              </ul>
              <p>{updateNote(targets)}</p>
            </>
          ))}
      </Dialog>
      {detail && (
        <VersionDialog
          pkg={detail}
          channel={channel}
          canChoose={detail.installed ? detail.origin === 'registry' : INSTALLABLE.has(detail.category)}
          busy={busy}
          onClose={() => setDetail(undefined)}
          onChoose={version => {
            if (!detail.installed) {
              setInstalling({ ...detail, version });
              setDetail(undefined);
              return;
            }
            void applyUpdates([{ name: detail.name, version }]).finally(() =>
              setDetail(current => (current === detail ? undefined : current)),
            );
          }}
        />
      )}
      {uninstalling !== undefined && (
        <UninstallDialog
          size="form"
          name={uninstalling}
          busy={busy}
          onClose={() => setUninstalling(undefined)}
          onConfirm={removeConfig => void uninstall(uninstalling, removeConfig)}
        />
      )}
    </Main>
  );
}

interface MarketEntryProps {
  pkg: MarketplacePackage;
  busy: boolean;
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
  const meta = partsText([
    pkg.author,
    pkg.downloads !== undefined && tr('downloadsPerMonth', { count: compactNumber(pkg.downloads) }),
    Number.isFinite(updated) && tr('updatedAt', { time: listTime(updated) }),
    pkg.license,
  ]);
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
        {meta && <p className="market-entry-meta">{meta}</p>}
        <div className="market-entry-actions">
          <Button variant="text" onClick={onDetail}>
            {tr('marketDetails')}
          </Button>
          {pkg.updatable && (
            <label className="field-check">
              <input
                type="checkbox"
                checked={selected}
                disabled={busy}
                onChange={event => onSelect(event.target.checked)}
              />
              {tr('updateTo', { version: pkg.version })}
            </label>
          )}
          {!INSTALLABLE.has(pkg.category) ? (
            <span className="market-entry-meta">{tr('managedByDependencies')}</span>
          ) : pkg.installed ? (
            <Button variant="text" danger disabled={busy} onClick={() => onAsk(false)}>
              {tr('uninstall')}
            </Button>
          ) : (
            <Button disabled={busy || !pkg.version} onClick={() => onAsk(true)}>
              {tr('install')}
            </Button>
          )}
        </div>
      </div>
    </li>
  );
}
