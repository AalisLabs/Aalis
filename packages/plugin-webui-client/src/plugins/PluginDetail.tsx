import type { WireConfigSchema } from '@aalis/schema-config';
import type { Localized, TextRef } from '@aalis/schema-i18n';
import { type ReactElement, useId, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useStillHere } from '../back';
import { Block } from '../components/Block';
import { Button } from '../components/Button';
import { ButtonLink } from '../components/ButtonLink';
import { Dialog } from '../components/Dialog';
import { Disclosure } from '../components/Disclosure';
import { EmptyState } from '../components/EmptyState';
import { FetchError, LogsLink } from '../components/FetchError';
import { List, ListItem } from '../components/List';
import { Menu } from '../components/Menu';
import { Panel } from '../components/Panel';
import { StatusText } from '../components/StatusText';
import { useToast } from '../components/Toast';
import { useFeatures } from '../connection';
import { compareText, listText } from '../format';
import { AttentionList } from '../health/AttentionList';
import { useAttention } from '../health/attention';
import { tr } from '../language';
import { instanceName, pageAddress, usePages } from '../pages/registry';
import { useLatestRequest } from '../requests';
import { deleteJson, postJson, RestError } from '../rest';
import { paths, useScrollToHash } from '../routes';
import { type Field, isSessionEntry } from '../settings/field';
import { SettingRow } from '../settings/SettingRow';
import { savePreference, serviceField, useServices } from '../settings/services';
import { Main, useShell } from '../shell/Shell';
import { t } from '../texts';
import { changePackage, type PluginAction, usePluginAction } from './action';
import { ConfigForm } from './ConfigForm';
import { Lines, UninstallDialog } from './disclosure';
import { labelOf, PluginListError, type PluginRow, useFindPlugin, usePackageManager, usePlugins } from './list';
import { Readme, useReadme } from './Readme';
import { type SessionPlaces, useSessionMarks, useSessionPlaces } from './session-marks';
import { markerOf, pluginName, reasonOf, restartedWith, rootAction, rootText, statusOf, unmetText } from './status';
import './PluginDetail.css';

// 插件详情，由宿主拼装，自上而下：头部（包名、版本、状态与原因、重载连带重启哪些，启停、重载、查看日志，主实例卸载、其余实例移除）、需要处理（这个插件的
// 提示）、说明（包里的 README）、配置、依赖与贡献（缺的服务写链与根）、服务偏好（本插件偏好）、页面、实例。没有内容的块不出现。管理动作写进去了就看头部的状态，出错用 Toast 报；
// 无论成败都重取插件列表

const enc = encodeURIComponent;

/** 桌面上插件区的主区：还没选插件。左栏是抽屉或收起着时，从这里打开它 */
export function PluginsHome() {
  const { reveal } = useShell();
  return (
    <Main>
      <Panel title={tr('plugins')}>
        <EmptyState
          title={tr('pluginsHomeTitle')}
          description={tr('pluginsHomeDescription')}
          action={<Button onClick={() => reveal('left')}>{tr('pluginsHomeOpen')}</Button>}
        />
      </Panel>
    </Main>
  );
}

export function PluginDetail() {
  const { instance } = useParams() as { instance: string };
  const { plugins, instances, error } = usePlugins();
  const row = instances.get(instance)?.row;
  if (row) {
    return (
      <Main>
        <Detail key={row.instanceId} row={row} />
      </Main>
    );
  }
  return (
    <Main>
      <Panel title={tr('plugins')} back={paths.plugins}>
        {error ? (
          <PluginListError />
        ) : (
          plugins && (
            <EmptyState
              title={tr('pluginMissingTitle')}
              description={tr('pluginMissingDescription', { instance })}
              action={<ButtonLink to={paths.market}>{tr('goToMarket')}</ButtonLink>}
            />
          )
        )}
      </Panel>
    </Main>
  );
}

function Detail({ row }: { row: PluginRow }) {
  // 从市场装完跳过来时落在配置区
  useScrollToHash('config');
  const schema = row.configSchema && Object.keys(row.configSchema).length > 0 ? row.configSchema : undefined;
  const places = useSessionPlaces(row.instanceId, Object.values(schema ?? {}).some(isSessionEntry));
  const { plugins } = usePlugins();
  const affected = restartedWith(row, plugins ?? []);
  return (
    <Panel title={labelOf(row)} meta={instanceName(row.instanceId)} back={paths.plugins}>
      <div className="page-screen plugin-detail">
        <Summary row={row} affected={affected} />
        <Notices row={row} />
        <ReadmeSection name={row.name} />
        {schema && <ConfigSection row={row} schema={schema} places={places} affected={affected.length} />}
        <Relations row={row} />
        <ServicePreferences row={row} places={places} />
        <Pages row={row} />
        {row.reusable && <Instances row={row} />}
      </div>
    </Panel>
  );
}

function Summary({ row, affected }: { row: PluginRow; affected: PluginRow[] }) {
  const action = usePluginAction(row.instanceId);
  const { busy, run } = action;
  // 装卸与市场共用一份进行状态，离开这一页之后在市场里也不会重复提交
  const packages = usePluginAction(row.instanceId, true);
  const { market } = usePlugins();
  const stillHere = useStillHere();
  const toast = useToast();
  const navigate = useNavigate();
  const packageManager = usePackageManager();
  const [uninstalling, setUninstalling] = useState(false);
  const [removing, setRemoving] = useState<PluginRow>();
  const [listing, setListing] = useState(false);
  const status = statusOf(row);
  const find = useFindPlugin();
  const reason = reasonOf(row, find);
  const base = `/api/plugins/${enc(row.instanceId)}`;
  const locked = row.self || busy !== undefined;
  const uninstall = (removeConfig: boolean) =>
    packages.run(
      'uninstall',
      tr('uninstall'),
      () => changePackage('uninstall', { name: row.name, removeConfig }),
      reply => {
        setUninstalling(false);
        market.reload();
        toast({ kind: 'success', text: reply.message });
        if (stillHere()) navigate(paths.plugins);
      },
      packageManager,
    );
  return (
    <div className="plugin-summary">
      <p className="plugin-summary-meta">
        {row.version ? tr('pluginVersion', { name: row.name, version: row.version }) : row.name}
      </p>
      <p className="plugin-summary-status">
        <StatusText state={status.state}>{status.short}</StatusText>
        {reason && <span className="plugin-summary-reason">{reason}</span>}
      </p>
      {row.self && <p className="plugin-summary-note">{tr('pluginSelfNote')}</p>}
      {affected.length > 0 && (
        <div className="plugin-summary-affected">
          <Disclosure expanded={listing} onToggle={() => setListing(!listing)}>
            {tr('reloadAffects', { count: affected.length })}
          </Disclosure>
          {listing && <p>{listText(affected.map(plugin => pluginName(plugin.instanceId, find)))}</p>}
        </div>
      )}
      <div className="page-actions">
        {row.state === 'disabled' ? (
          <Button
            variant="primary"
            busy={busy === 'enable'}
            disabled={busy !== undefined}
            onClick={() =>
              run('enable', tr('enable'), () => postJson<'POST /api/plugins/:name/enable'>(`${base}/enable`, {}))
            }
          >
            {tr('enable')}
          </Button>
        ) : (
          <>
            <Button
              busy={busy === 'disable'}
              disabled={locked}
              onClick={() =>
                run('disable', tr('disable'), () => postJson<'POST /api/plugins/:name/disable'>(`${base}/disable`, {}))
              }
            >
              {tr('disable')}
            </Button>
            <Button
              busy={busy === 'reload'}
              disabled={busy !== undefined}
              onClick={() =>
                run('reload', tr('reload'), () => postJson<'POST /api/plugins/:name/reload'>(`${base}/reload`, {}))
              }
            >
              {tr('reload')}
            </Button>
          </>
        )}
        <LogsLink source={row.instanceId} />
        {row.instanceId === row.name ? (
          <Button
            variant="text"
            danger
            disabled={locked || packages.busy !== undefined}
            onClick={() => setUninstalling(true)}
          >
            {tr('uninstall')}
          </Button>
        ) : (
          <Button variant="text" danger disabled={busy !== undefined} onClick={() => setRemoving(row)}>
            {tr('removeInstance')}
          </Button>
        )}
      </div>
      {uninstalling && (
        <UninstallDialog
          label={labelOf(row)}
          name={row.name}
          busy={packages.busy === 'uninstall'}
          onClose={() => setUninstalling(false)}
          onConfirm={uninstall}
        />
      )}
      <RemoveInstanceDialog target={removing} current={row} action={action} onClose={() => setRemoving(undefined)} />
    </div>
  );
}

/** 这个插件的提示：故障原因写在头部、缺的服务写在依赖块，这里不重复 */
function Notices({ row }: { row: PluginRow }) {
  const own = (useAttention().items ?? []).filter(item => item.kind === 'notice' && item.instance === row.instanceId);
  if (own.length === 0) return null;
  return (
    <Block title={tr('needsAttention')}>
      <AttentionList items={own} named={false} />
    </Block>
  );
}

/** 说明：缺省收起，展开时才取，读本机装着的这份；一个包的几个实例是同一份 */
function ReadmeSection({ name }: { name: string }) {
  const [open, setOpen] = useState(false);
  const readme = useReadme(open ? { name } : undefined);
  return (
    <Block
      title={
        <Disclosure expanded={open} onToggle={() => setOpen(!open)}>
          {tr('readme')}
        </Disclosure>
      }
    >
      {open && <Readme readme={readme} level={4} />}
    </Block>
  );
}

interface RemoveInstanceDialogProps {
  /** 要移除的实例；没有时确认框关着 */
  target?: PluginRow;
  /** 正在看的实例 */
  current: PluginRow;
  action: PluginAction;
  onClose(): void;
}

/** 移除一个后缀实例：先确认，它的配置一并从配置文件删除；移除的是正在看的实例时回到主实例 */
function RemoveInstanceDialog({ target, current, action, onClose }: RemoveInstanceDialogProps) {
  const navigate = useNavigate();
  const stillHere = useStillHere();
  const begin = useLatestRequest(target);
  const remove = (plugin: PluginRow) => {
    const active = begin();
    return action.run(
      'remove-instance',
      tr('removeInstance'),
      () => deleteJson<'DELETE /api/plugins/:instanceId/instance'>(`/api/plugins/${enc(plugin.instanceId)}/instance`),
      () => {
        if (active()) onClose();
        if (plugin.instanceId === current.instanceId && stillHere()) navigate(paths.plugin(current.name));
      },
      plugin.instanceId,
    );
  };
  return (
    <Dialog
      open={target !== undefined}
      title={target ? tr('removeInstanceConfirm', { name: instanceName(target.instanceId) ?? '' }) : ''}
      onClose={onClose}
      footer={
        <>
          <Button data-autofocus onClick={onClose}>
            {tr('cancel')}
          </Button>
          <Button
            variant="primary"
            danger
            busy={action.busy === 'remove-instance'}
            onClick={() => target && void remove(target)}
          >
            {tr('remove')}
          </Button>
        </>
      }
    >
      <p>{tr('removeInstanceNote')}</p>
    </Dialog>
  );
}

function ConfigSection({
  row,
  schema,
  places,
  affected,
}: {
  row: PluginRow;
  schema: Localized<WireConfigSchema>;
  places?: SessionPlaces;
  affected: number;
}) {
  const { refresh, error } = usePlugins();
  const [waiting, setWaiting] = useState(false);
  const [result, setResult] = useState<string>();
  // 写进配置文件之后换上新的表单：重取的配置一样（无改动）时也换。别处改了配置由表单自己处理，不重挂
  const [generation, setGeneration] = useState(0);
  // 配置已写入，等插件列表读取成功才能换底稿。期间保留提交的值，避免重复提交整组或密钥。
  if (waiting && !error) {
    setWaiting(false);
    setGeneration(n => n + 1);
  }
  return (
    <section id="config" className="page-block">
      <ConfigForm
        key={generation}
        row={row}
        schema={schema}
        places={places}
        result={result}
        waiting={waiting}
        affected={affected}
        onSaved={async message => {
          await refresh();
          setResult(message);
          setWaiting(true);
        }}
      />
      {waiting && error && (
        <p className="fetch-error" role="alert">
          {tr('configRefreshFailed', { error: error.message })}
          <Button variant="text" onClick={() => void refresh()}>
            {tr('retry')}
          </Button>
        </p>
      )}
    </section>
  );
}

/**
 * 依赖与贡献：要的服务就绪没有。缺的服务每条写链与根，根停用的一键启用它，根失败或待配置的去它那里处理（失败时启用只是重试，
 * 配置错了还会失败），没有提供者与成环只写说明；在等的写等谁启动。另写它提供的服务（包清单声明的与此刻在提供的并排，见
 * {@link providedLines}）、工具、指令与扩展
 */
function Relations({ row }: { row: PluginRow }) {
  const { plugins } = usePlugins();
  const find = useFindPlugin();
  const { busy, run } = usePluginAction();
  /** 此刻在提供这个服务的插件 */
  const providing = (service: string) => (plugins ?? []).filter(plugin => Object.hasOwn(plugin.providing, service));
  /** 包清单声明要提供这个服务的插件：没在跑的只有这样认得出 */
  const declaring = (service: string) => (plugins ?? []).filter(plugin => plugin.declaredProvides?.includes(service));
  const names = (rows: PluginRow[]) => listText(rows.map(labelOf));
  const unmet = new Set([...row.lacking, ...row.waiting].map(({ service }) => service));
  // 宿主自己提供的服务（登记方不是任何插件、此刻也不缺）不列
  const satisfied = row.requiredServices.flatMap(service => {
    const by = providing(service);
    return unmet.has(service) || by.length === 0 ? [] : [tr('serviceProviders', { service, providers: names(by) })];
  });
  const optional = row.optionalServices.flatMap(service => {
    const live = providing(service);
    if (live.length > 0) return [tr('serviceProviders', { service, providers: names(live) })];
    const idle = declaring(service);
    return idle.length > 0 ? [tr('serviceProvidersIdle', { service, providers: names(idle) })] : [];
  });
  const provided = providedLines(row);
  const lines: Array<[string, string[] | ReactElement]> = [
    [tr('relationsOptional'), optional],
    [tr('declaredServices'), row.declaredProvides ?? []],
    [tr('providingServices'), provided.length > 0 ? <ul className="plugin-needs">{provided}</ul> : []],
    [tr('relationsTools'), row.tools],
    [tr('relationsCommands'), row.commands.map(name => `/${name}`)],
    [tr('relationsEvents'), row.extends?.events ?? []],
    [tr('relationsHooks'), row.extends?.hooks ?? []],
  ];
  if (unmet.size + satisfied.length === 0 && lines.every(([, items]) => Array.isArray(items) && items.length === 0)) {
    return null;
  }
  return (
    <Block title={tr('relationsTitle')}>
      <Lines lines={lines}>
        {unmet.size + satisfied.length > 0 && (
          <div className="page-info-item">
            <dt>{tr('relationsRequired')}</dt>
            <dd>
              <ul className="plugin-needs">
                {row.lacking.map(({ service, chain, root }) => {
                  const go = rootAction(root, find);
                  const enable = root.kind === 'disabled' && {
                    id: `enable:${root.instance}`,
                    label: tr('enablePlugin', { name: pluginName(root.instance, find) }),
                  };
                  return (
                    <li key={JSON.stringify([service, chain, root])}>
                      <StatusText state="attention">{tr('serviceLacking', { service })}</StatusText>
                      <span>{unmetText({ service, chain, root }, find)}</span>
                      {enable ? (
                        <Button
                          busy={busy === enable.id}
                          disabled={busy !== undefined}
                          onClick={() =>
                            run(
                              enable.id,
                              enable.label,
                              () =>
                                postJson<'POST /api/plugins/:name/enable'>(
                                  `/api/plugins/${enc(root.instance)}/enable`,
                                  {},
                                ),
                              undefined,
                              root.instance,
                            )
                          }
                        >
                          {enable.label}
                        </Button>
                      ) : (
                        go && <ButtonLink to={go.to}>{go.label}</ButtonLink>
                      )}
                    </li>
                  );
                })}
                {row.waiting.map(({ service, chain, root }) => (
                  <li key={JSON.stringify([service, chain, root])}>
                    <StatusText state="running">
                      {tr('serviceWaiting', { service, reason: rootText(root, find) })}
                    </StatusText>
                  </li>
                ))}
                {satisfied.map(line => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </dd>
          </div>
        )}
      </Lines>
    </Block>
  );
}

/**
 * 此刻在提供的服务一行一个，多于一条的写条数。读得到包清单时另标两种对不上：在提供却没声明的（包清单漏写）；声明了却没在提供的，
 * 插件在运行时是问题，没在运行（停用、失败、在等、启动中）时照它的状态写一句
 */
function providedLines(row: PluginRow): ReactElement[] {
  const declared = row.declaredProvides;
  const missing = (declared ?? []).filter(service => !Object.hasOwn(row.providing, service));
  return [
    ...Object.entries(row.providing).map(([service, count]) => (
      <li key={`p:${service}`}>
        <span>{count > 1 ? tr('serviceEntries', { service, count }) : service}</span>
        {declared && !declared.includes(service) && (
          <StatusText state="attention">{tr('serviceUndeclared')}</StatusText>
        )}
      </li>
    )),
    ...(row.state === 'active'
      ? missing.map(service => (
          <li key={`m:${service}`}>
            <span>{service}</span>
            <StatusText state="attention">{tr('serviceNotProvided')}</StatusText>
          </li>
        ))
      : missing.length > 0
        ? [<li key="idle">{tr('servicesIdle', { status: statusOf(row).short, services: missing })}</li>]
        : []),
  ];
}

/** 此刻选中那一家的依据 */
const BASIS: Record<PluginRow['serviceSelections'][string]['basis'], TextRef> = {
  plugin: t('basisPlugin'),
  global: t('basisGlobal'),
  rank: t('basisRank'),
};

/**
 * 本插件偏好：它声明的服务里有几个提供者（或设过偏好）的各一行，设了只对它生效，「跟随全局」清除；每行写它此刻用的那一家
 * 与依据。可按会话设置的项全局层由这个服务的偏好承担的（字段声明 session.preference），会话设置服务在时这一行总列出、另带
 * 可按会话设置的两个标记。什么时候不该设写在提示里，两类会出错的服务见用户文档的服务偏好一节
 */
function ServicePreferences({ row, places }: { row: PluginRow; places?: SessionPlaces }) {
  const { services, failure } = useServices();
  const { refresh } = usePlugins();
  const { settings } = useFeatures();
  const declared = new Set([...row.requiredServices, ...row.optionalServices]);
  const own = (name: string) =>
    Object.hasOwn(row.servicePreferences, name) ? row.servicePreferences[name] : undefined;
  /** 全局层由这个服务的偏好承担的那一项 */
  const fields = new Map<string, { name: string; field: Field }>();
  for (const [name, field] of settings ? Object.entries(row.configSchema ?? {}) : []) {
    if (!isSessionEntry(field)) continue;
    const service = field.session.preference;
    if (service !== undefined && !fields.has(service)) fields.set(service, { name, field });
  }
  const shown = (services ?? []).filter(
    service =>
      declared.has(service.name) &&
      (service.providers.length > 1 || own(service.name) !== undefined || fields.has(service.name)),
  );
  if (!failure && shown.length === 0) return null;
  const save = (name: string) => async (contextId: unknown) => {
    await savePreference(`/api/plugins/${enc(row.instanceId)}/services/${enc(name)}/prefer`, contextId);
    await refresh();
  };
  return (
    <Block title={tr('servicePreferences')}>
      <p className="settings-note">{tr('servicePreferencesNote')}</p>
      {failure && <FetchError {...failure} />}
      <div className="settings-rows">
        {shown.map(service => {
          const preferred = own(service.name);
          const missing = preferred !== undefined && !service.providers.some(p => p.contextId === preferred);
          const effective = row.serviceSelections[service.name];
          const using =
            effective &&
            tr('usingProviderBy', {
              provider: service.providers.find(p => p.contextId === effective.contextId)?.label ?? effective.contextId,
              basis: BASIS[effective.basis],
            });
          const missingText = missing ? tr('providerAbsent') : undefined;
          const backing = fields.get(service.name);
          return (
            <div key={service.name}>
              <SettingRow
                field={serviceField(service)}
                value={preferred}
                source={preferred === undefined ? undefined : tr('basisPlugin')}
                note={
                  missingText && using ? tr('notePair', { first: missingText, second: using }) : (missingText ?? using)
                }
                unset={tr('followGlobalPreference')}
                reset={preferred === undefined ? undefined : tr('followGlobal')}
                save={save(service.name)}
              />
              {backing && <PreferenceMarks name={backing.name} field={backing.field} places={places} />}
            </div>
          );
        })}
      </div>
    </Block>
  );
}

/** 由服务偏好承担全局层的那一项的两个标记（可按会话设置、另有 N 处设置），写在偏好那一行下面 */
function PreferenceMarks({ name, field, places }: { name: string; field: Field; places?: SessionPlaces }) {
  const { badges, list } = useSessionMarks(field, name, places);
  if (!badges) return null;
  return (
    <div className="plugin-preference-marks">
      <div className="plugin-preference-badges">{badges}</div>
      {list}
    </div>
  );
}

/** 这个插件登记的页面，只有会话面板没有独立地址 */
function Pages({ row }: { row: PluginRow }) {
  const { pages } = usePages();
  const own = (pages ?? []).filter(page => page.instance === row.instanceId);
  if (own.length === 0) return null;
  return (
    <Block title={tr('pages')}>
      <ul className="plugin-pages">
        {own.map(page => {
          const to = pageAddress(page);
          return <li key={page.key}>{to ? <Link to={to}>{page.title}</Link> : page.title}</li>;
        })}
      </ul>
    </Block>
  );
}

/** 多开的插件：列出全部实例，新建与移除（主实例不能移除） */
function Instances({ row }: { row: PluginRow }) {
  const { plugins } = usePlugins();
  const action = usePluginAction();
  const { busy, run } = action;
  const toast = useToast();
  const navigate = useNavigate();
  const stillHere = useStillHere();
  const inputId = useId();
  const [suffix, setSuffix] = useState('');
  const begin = useLatestRequest();
  const [problem, setProblem] = useState<string>();
  const [removing, setRemoving] = useState<PluginRow>();
  const instances = (plugins ?? [])
    .filter(plugin => plugin.name === row.name)
    .sort((a, b) =>
      a.instanceId === a.name ? -1 : b.instanceId === b.name ? 1 : compareText(a.instanceId, b.instanceId),
    );

  const create = () => {
    const current = begin();
    setProblem(undefined);
    void run(
      'create-instance',
      tr('createInstance'),
      async () => {
        try {
          return await postJson<'POST /api/plugins/:name/instances'>(`/api/plugins/${enc(row.name)}/instances`, {
            suffix: suffix.trim(),
          });
        } catch (err) {
          // 写法不对、已存在这类可以就地改正的写在输入框下，其余（实例已登记、只是没写进文件）照常报
          if (current() && err instanceof RestError && err.status === 400) {
            setProblem(err.message);
            return undefined;
          }
          throw err;
        }
      },
      reply => {
        if (!reply) return;
        toast({ kind: 'success', text: reply.message });
        setSuffix('');
        if (stillHere()) navigate(paths.plugin(reply.instanceId));
      },
    );
  };

  return (
    <Block title={tr('instances')}>
      <List label={tr('instances')}>
        {instances.map(plugin => {
          const name = instanceName(plugin.instanceId);
          const status = statusOf(plugin);
          return (
            <ListItem
              key={plugin.instanceId}
              to={paths.plugin(plugin.instanceId)}
              title={name ?? tr('mainInstance')}
              meta={status.state && status.short}
              marker={markerOf(status)}
              current={plugin.instanceId === row.instanceId}
              menu={
                name !== undefined && (
                  <Menu
                    label={tr('more')}
                    items={[{ label: tr('remove'), danger: true, onSelect: () => setRemoving(plugin) }]}
                  />
                )
              }
            />
          );
        })}
      </List>
      <form
        className="plugin-instance-form"
        onSubmit={event => {
          event.preventDefault();
          create();
        }}
      >
        <label htmlFor={inputId}>{tr('newInstanceName')}</label>
        <div className="plugin-instance-input">
          <input
            id={inputId}
            disabled={busy === 'create-instance'}
            value={suffix}
            placeholder={tr('newInstancePlaceholder')}
            aria-invalid={problem ? true : undefined}
            onChange={event => setSuffix(event.target.value)}
          />
          <Button type="submit" busy={busy === 'create-instance'} disabled={!suffix.trim() || busy !== undefined}>
            {tr('createInstance')}
          </Button>
        </div>
        {problem && <p className="field-problem">{problem}</p>}
      </form>
      <RemoveInstanceDialog target={removing} current={row} action={action} onClose={() => setRemoving(undefined)} />
    </Block>
  );
}
