import { DEFAULT_SUBSYSTEM_METADATA } from '@aalis/api-webui';
import { FolderSearch, Store } from 'lucide-react';
import { type ReactNode, useId, useState } from 'react';
import { useLocation, useParams } from 'react-router';
import { Button } from '../components/Button';
import { Dialog } from '../components/Dialog';
import { FetchError } from '../components/FetchError';
import { IconButton } from '../components/IconButton';
import { List, ListItem } from '../components/List';
import { Panel } from '../components/Panel';
import { useToast } from '../components/Toast';
import { Toggle } from '../components/Toggle';
import { compareText, lower } from '../format';
import { type Row, Rows } from '../health/AttentionList';
import { text, tr } from '../language';
import { instanceName } from '../pages/registry';
import { deleteJson, messageOf, postJson } from '../rest';
import { paths } from '../routes';
import { Left } from '../shell/Shell';
import { usePluginAction } from './action';
import { ownedSecrets } from './disclosure';
import { labelOf, type PluginRow, pluginMatches, useHost, usePlugins } from './list';
import { hasProblem, markerOf, statusOf } from './status';
import './PluginTree.css';

// 插件区的左栏：头部可以重新扫描插件目录（手动放进来的插件包靠它加载），顶上是市场、筛选框（与全局搜索同一规则）与
// 「只看有问题的」，两样叠加，下面是已安装的实例树，按子系统分组到插件、再到实例。组名与顺序取 api-webui 的子系统
// 目录，不认识的按原样排在后面，没声明的归「其他」。正常运行的行不写状态。最下面是没有装载的插件留下的配置段与没人引用的
// 密钥

const SUBSYSTEMS = new Map(DEFAULT_SUBSYSTEM_METADATA.map(entry => [entry.id, entry]));

/** 一个插件：主实例（没有时是第一个实例）与其余实例 */
interface PluginItem {
  main: PluginRow;
  others: PluginRow[];
}

interface PluginGroup {
  key: string;
  label: string;
  items: PluginItem[];
}

/** 组名：目录里的取字典，目录外的按 id 原样 */
const groupName = (subsystem: string) => {
  const known = SUBSYSTEMS.get(subsystem);
  return known ? text(known.label) : subsystem;
};

/** 排序键：目录里的按目录的顺序，目录外的按名字排在后面，没声明的在最后 */
const rank = (subsystem: string | undefined): [number, number, string] => {
  if (subsystem === undefined) return [2, 0, ''];
  const known = SUBSYSTEMS.get(subsystem);
  return known ? [0, known.order, ''] : [1, 0, subsystem];
};

function groupsOf(rows: readonly PluginRow[]): PluginGroup[] {
  const byName = new Map<string, PluginRow[]>();
  for (const row of rows) byName.set(row.name, [...(byName.get(row.name) ?? []), row]);
  const groups = new Map<string | undefined, PluginItem[]>();
  for (const instances of byName.values()) {
    const main = instances.find(row => row.instanceId === row.name) ?? instances[0];
    const others = instances.filter(row => row !== main).sort((a, b) => compareText(a.instanceId, b.instanceId));
    groups.set(main.subsystem, [...(groups.get(main.subsystem) ?? []), { main, others }]);
  }
  return [...groups]
    .sort(([a], [b]) => {
      const [x, y] = [rank(a), rank(b)];
      return x[0] - y[0] || x[1] - y[1] || compareText(x[2], y[2]);
    })
    .map(([subsystem, items]) => ({
      key: subsystem ?? '',
      label: subsystem === undefined ? tr('other') : groupName(subsystem),
      items: items.sort((a, b) => compareText(labelOf(a.main), labelOf(b.main))),
    }));
}

/** 筛选：留下自己或其余实例符合筛选条件的插件，其余实例只留满足的 */
function narrow(groups: PluginGroup[], needle: string, problemsOnly: boolean): PluginGroup[] {
  if (!needle && !problemsOnly) return groups;
  const keep = (row: PluginRow) => (!problemsOnly || hasProblem(row)) && (!needle || pluginMatches(row, needle));
  return groups.flatMap(group => {
    const items = group.items.flatMap(({ main, others }) => {
      const kept = others.filter(keep);
      return keep(main) || kept.length > 0 ? [{ main, others: kept }] : [];
    });
    return items.length > 0 ? [{ ...group, items }] : [];
  });
}

export function PluginTree() {
  const { plugins, error, refresh } = usePlugins();
  const host = useHost();
  const action = usePluginAction();
  const toast = useToast();
  const [query, setQuery] = useState('');
  const [problemsOnly, setProblemsOnly] = useState(false);
  const onMarket = useLocation().pathname === paths.market;
  const needle = lower(query.trim());
  const groups = narrow(groupsOf(plugins ?? []), needle, problemsOnly);
  const rescan = () =>
    action.run(
      'rescan',
      tr('pluginTreeRescan'),
      () => postJson('/api/plugins/scan', {}),
      reply => toast({ kind: 'success', text: messageOf(reply) ?? tr('pluginTreeRescanned') }),
    );

  return (
    <Left label={tr('plugins')}>
      <Panel
        title={tr('plugins')}
        back={paths.home}
        actions={
          <IconButton
            icon={FolderSearch}
            label={tr('pluginTreeRescan')}
            disabled={action.busy !== undefined}
            onClick={() => void rescan()}
          />
        }
      >
        <div className="plugin-tree">
          <List label={tr('market')}>
            <ListItem
              to={paths.market}
              current={onMarket}
              title={
                <span className="pinned-title">
                  <Store aria-hidden />
                  {tr('market')}
                </span>
              }
            />
          </List>
          <input
            type="search"
            className="plugin-tree-search"
            aria-label={tr('pluginTreeFilter')}
            placeholder={tr('pluginTreeFilter')}
            value={query}
            onChange={event => setQuery(event.target.value)}
          />
          <div className="plugin-tree-filter">
            <span aria-hidden>{tr('pluginTreeProblemsOnly')}</span>
            <Toggle label={tr('pluginTreeProblemsOnly')} checked={problemsOnly} onChange={setProblemsOnly} />
          </div>
          {error && (
            <FetchError
              what={tr('pluginList')}
              error={error}
              retry={() => void refresh()}
              stale={plugins !== undefined}
              inline
              source={host}
            />
          )}
          {plugins && groups.length === 0 && (
            <p className="plugin-tree-note">
              {tr(needle ? 'pluginTreeNoMatches' : problemsOnly ? 'pluginTreeNoProblems' : 'pluginTreeEmpty')}
            </p>
          )}
          {groups.map(group => (
            <Group key={group.key} group={group} />
          ))}
          <Leftovers />
        </div>
      </Panel>
    </Left>
  );
}

function Group({ group }: { group: PluginGroup }) {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <h3 id={id} className="section-heading plugin-tree-heading">
        {group.label}
      </h3>
      <List label={group.label}>
        {group.items.map(item => (
          <InstanceRow key={item.main.instanceId} row={item.main} title={labelOf(item.main)}>
            {item.others.length > 0 && (
              <List label={tr('pluginTreeOtherInstances', { name: labelOf(item.main) })}>
                {item.others.map(row => (
                  <InstanceRow key={row.instanceId} row={row} title={instanceName(row.instanceId) ?? row.instanceId} />
                ))}
              </List>
            )}
          </InstanceRow>
        ))}
      </List>
    </section>
  );
}

function InstanceRow({ row, title, children }: { row: PluginRow; title: string; children?: ReactNode }) {
  const { instance } = useParams();
  const status = statusOf(row);
  return (
    <ListItem
      to={paths.plugin(row.instanceId)}
      title={title}
      meta={status.state && status.short}
      marker={markerOf(status)}
      current={instance === row.instanceId}
    >
      {children}
    </ListItem>
  );
}

/** 要删的一项：没有装载的插件留下的配置段，或没人引用的密钥 */
type Removal = { kind: 'leftover'; instanceId: string } | { kind: 'secret'; key: string };

/**
 * 没有装载的插件留下的配置段（写只有它引用、随它删掉的密钥数）与没人引用的密钥，各一组，都可以删，删之前确认。不进「需要处理」；
 * 两样都没有时不出现。删完与别的管理动作一样重取插件列表
 */
function Leftovers() {
  const { leftovers, unreferencedSecrets, secretRefCounts } = usePlugins();
  const action = usePluginAction();
  const [target, setTarget] = useState<Removal>();
  const actionName = (removal: Removal) =>
    removal.kind === 'leftover'
      ? tr('deleteLeftover', { instance: removal.instanceId })
      : tr('deleteSecret', { key: removal.key });
  const ask = (removal: Removal) => (
    <Button aria-label={actionName(removal)} disabled={action.busy !== undefined} onClick={() => setTarget(removal)}>
      {tr('delete')}
    </Button>
  );
  const remove = (removal: Removal) =>
    action.run(
      'remove-leftover',
      actionName(removal),
      () =>
        deleteJson(
          removal.kind === 'leftover'
            ? `/api/plugins/${encodeURIComponent(removal.instanceId)}/leftover`
            : `/api/secrets/${encodeURIComponent(removal.key)}`,
        ),
      () => setTarget(undefined),
    );
  return (
    <>
      <Removable
        label={tr('leftoverConfigs')}
        rows={leftovers.map(({ instanceId, config }): Row => {
          const secrets = ownedSecrets([config], secretRefCounts);
          return {
            key: instanceId,
            title: instanceId,
            detail: secrets > 0 ? tr('leftoverSecrets', { count: secrets }) : undefined,
            action: ask({ kind: 'leftover', instanceId }),
          };
        })}
      />
      <Removable
        label={tr('unreferencedSecrets')}
        rows={unreferencedSecrets.map((key): Row => ({ key, title: key, action: ask({ kind: 'secret', key }) }))}
      />
      <Dialog
        open={target !== undefined}
        title={
          target === undefined
            ? ''
            : target.kind === 'leftover'
              ? tr('deleteLeftoverConfirm', { instance: target.instanceId })
              : tr('deleteSecretConfirm', { key: target.key })
        }
        onClose={() => setTarget(undefined)}
        footer={
          <>
            <Button data-autofocus onClick={() => setTarget(undefined)}>
              {tr('cancel')}
            </Button>
            <Button
              variant="primary"
              danger
              busy={action.busy === 'remove-leftover'}
              onClick={() => target && void remove(target)}
            >
              {tr('delete')}
            </Button>
          </>
        }
      >
        <p>{target?.kind === 'secret' ? tr('deleteSecretNote') : tr('deleteLeftoverNote')}</p>
      </Dialog>
    </>
  );
}

/** 一组可删的行：组名与各行，空的不出现 */
function Removable({ label, rows }: { label: string; rows: Row[] }) {
  const id = useId();
  if (rows.length === 0) return null;
  return (
    <section aria-labelledby={id}>
      <h3 id={id} className="section-heading plugin-tree-heading">
        {label}
      </h3>
      <div className="plugin-tree-removable">
        <Rows rows={rows} />
      </div>
    </section>
  );
}
