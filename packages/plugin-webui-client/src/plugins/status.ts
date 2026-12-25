import type { UnmetRoot as DeclaredRoot, UnmetService as DeclaredService } from '@aalis/api-doctor';
import { type Localized, textClauses } from '@aalis/schema-i18n';
import { listText } from '../format';
import { text, tr } from '../language';
import { withInstance } from '../pages/registry';
import { paths } from '../routes';
import { labelOf, type PluginRow } from './list';

// 插件实例的状态写成一句：插件树上只写短的一句，详情的头部与「需要处理」另写原因，依赖块逐条写缺的服务。缺的服务写链与根
// （服务端按共享判据算好，这里照字段写），链上的显示名与根插件的待配置项从插件列表取；根失败的报错只写第一行，全文在根插件
// 自己的那一行与它的详情里。正常运行不上色；配置里有不合法的值的标成需要处理，原因之后另写不合法的项，去它的配置区

interface PluginStatus {
  state?: 'attention' | 'error' | 'running' | 'inactive';
  /** 运行中、启动中、正在关、缺服务、等待启动、待配置、失败、已停用、已卸载 */
  short: string;
}

/** 插件列表交来的缺服务：根的失败说明已按读者语言渲染成字符串 */
type UnmetRoot = Localized<DeclaredRoot>;
type UnmetService = Localized<DeclaredService>;

/** 按实例找插件列表里的一行 */
type FindPlugin = (instance: string) => PluginRow | undefined;

/** 插件实例的名字：显示名（多实例带实例名），插件列表里没有时是实例 id */
export const pluginName = (instance: string, find: FindPlugin): string => {
  const row = find(instance);
  return row ? withInstance(labelOf(row), instance) : instance;
};

/** 状态短句与标记；配置里有不合法的值时，运行中、启动中、正在关与等待启动的标成需要处理，短句照旧 */
export function statusOf(row: Pick<PluginRow, 'state' | 'lacking' | 'unconfigured' | 'invalid'>): PluginStatus {
  const status = stateStatus(row);
  return row.invalid.length > 0 && (status.state === undefined || status.state === 'running')
    ? { ...status, state: 'attention' }
    : status;
}

function stateStatus(row: Pick<PluginRow, 'state' | 'lacking' | 'unconfigured'>): PluginStatus {
  switch (row.state) {
    case 'active':
      return { short: tr('running') };
    case 'activating':
      return { state: 'running', short: tr('stateStarting') };
    case 'deactivating':
      return { state: 'running', short: tr('stateClosing') };
    case 'pending':
      return row.lacking.length > 0
        ? { state: 'attention', short: tr('stateLacking') }
        : { state: 'running', short: tr('stateWaiting') };
    case 'error':
      return row.unconfigured.length > 0
        ? { state: 'attention', short: tr('stateUnconfigured') }
        : { state: 'error', short: tr('failed') };
    case 'disabled':
      return { state: 'inactive', short: tr('stateDisabled') };
    case 'disposed':
      return { state: 'inactive', short: tr('stateDisposed') };
  }
}

/**
 * 重载或停用 row 时跟着重启的插件：它们必需的某个服务此刻只有要停下的这些在提供，逐层往外找，与内核定的那一批相同。可选的依赖、
 * 还有别的插件在提供的、宿主自己提供的不算
 */
export function restartedWith(row: PluginRow, plugins: readonly PluginRow[]): PluginRow[] {
  const down = new Set([row]);
  const running = plugins.filter(({ state }) => state === 'active' || state === 'activating');
  for (const { providing } of down)
    for (const service of Object.keys(providing)) {
      if (running.some(plugin => !down.has(plugin) && Object.hasOwn(plugin.providing, service))) continue;
      for (const plugin of running) if (plugin.requiredServices.includes(service)) down.add(plugin);
    }
  down.delete(row);
  return [...down];
}

/** 列表行首的标记：失败是出错，缺服务、待配置与配置里有不合法的值是需要处理，其余没有 */
export const markerOf = ({ state }: PluginStatus) => (state === 'error' || state === 'attention' ? state : undefined);

/**
 * 缺的服务按根合并：同一个根只留最短的那条链。插件常同时要一个服务与依赖它的另一个服务（会话服务要记忆，也要要记忆的会话管理），
 * 根是同一个，写一次就说清了
 */
export function byRoot(lacking: readonly UnmetService[]): UnmetService[] {
  const shortest = new Map<string, UnmetService>();
  for (const unmet of lacking) {
    const key = JSON.stringify(unmet.root);
    const kept = shortest.get(key);
    if (!kept || unmet.chain.length < kept.chain.length) shortest.set(key, unmet);
  }
  return [...shortest.values()];
}

/** 写原因要读的 */
type Reasoned = Pick<PluginRow, 'state' | 'waitingFor' | 'error' | 'lacking' | 'waiting' | 'unconfigured' | 'invalid'>;

/** 状态与原因写成一句：「缺服务：…」「等待启动：…」「正在关：在等 …」「待配置：…」「失败：…」，没有原因时只写状态 */
export function statusLine(row: Reasoned, find: FindPlugin): string {
  const { short } = statusOf(row);
  const reason = reasonOf(row, find);
  return reason ? tr('statusReason', { status: short, reason }) : short;
}

/**
 * 状态短句之后的原因：缺服务按根写各条链，等待启动写在等的根插件（链的最后一个），正在关写它在等的别的插件（没在等别的
 * 插件时不写），待配置写没填的键，失败写失败说明；配置里有不合法的值时，之后另写它们的位置
 */
export function reasonOf(row: Reasoned, find: FindPlugin): string | undefined {
  const reason = stateReason(row, find);
  if (row.invalid.length === 0) return reason;
  const invalid = tr('invalidValues', { paths: row.invalid.map(issue => issue.path) });
  return reason ? text(textClauses([reason, invalid])) : invalid;
}

function stateReason(row: Reasoned, find: FindPlugin): string | undefined {
  if (row.state === 'pending') {
    if (row.lacking.length > 0) return text(textClauses(byRoot(row.lacking).map(unmet => unmetText(unmet, find))));
    const waited = new Set(row.waiting.map(({ chain }) => pluginName(chain[chain.length - 1], find)));
    return waited.size > 0 ? listText([...waited]) : undefined;
  }
  if (row.state === 'deactivating') {
    const waited = (row.waitingFor ?? []).map(instance => pluginName(instance, find));
    return waited.length > 0 ? tr('closingWaitsFor', { names: waited }) : undefined;
  }
  if (row.state === 'error')
    return row.unconfigured.length > 0 ? listText(row.unconfigured) : (row.error ?? tr('reasonInLogs'));
  return undefined;
}

/**
 * 链的根是什么情形：失败的只写报错的第一行，依赖它的每一行都带这一句，全文在根插件自己那一行。服务端比客户端新时会有
 * 这里不认识的根，写「原因见日志」
 */
export function rootText(root: UnmetRoot, find: FindPlugin): string {
  switch (root.kind) {
    case 'error': {
      const keys = find(root.instance)?.unconfigured ?? [];
      return keys.length > 0
        ? tr('rootUnconfigured', { keys })
        : tr('rootFailed', { error: root.error?.split('\n')[0] ?? tr('reasonInLogs') });
    }
    case 'disabled':
      return tr('stateDisabled');
    case 'starting':
      return tr('rootStarting', { name: pluginName(root.instance, find) });
    case 'withdrawn':
      return tr('rootWithdrawn', { service: root.service });
    case 'unprovided':
      return tr('rootUnprovided', { service: root.service });
    case 'cycle':
      return tr('rootCycle', { instances: root.instances.map(instance => pluginName(instance, find)) });
    default:
      // 契约加了一种根而这里没跟上时编译不过
      root satisfies never;
      return tr('reasonInLogs');
  }
}

/** 一条缺的服务：链上的插件，括号里写根的情形；没有链（没有提供者）时只写根 */
export function unmetText({ chain, root }: UnmetService, find: FindPlugin): string {
  const path = chain.map(instance => pluginName(instance, find)).join(' → ');
  return path ? tr('unmetChain', { chain: path, root: rootText(root, find) }) : rootText(root, find);
}

interface Link {
  to: string;
  label: string;
}

/** 去根插件处理：待配置的去它的配置区，失败、停用与在运行却没在提供的去它的详情；没有提供者、成环与在等时没有根插件可去 */
export function rootAction(root: UnmetRoot, find: FindPlugin): Link | undefined {
  if (root.kind !== 'error' && root.kind !== 'disabled' && root.kind !== 'withdrawn') return undefined;
  const name = pluginName(root.instance, find);
  return root.kind === 'error' && (find(root.instance)?.unconfigured.length ?? 0) > 0
    ? { to: paths.plugin(root.instance, 'config'), label: tr('goConfigureNamed', { name }) }
    : { to: paths.plugin(root.instance), label: tr('goResolveNamed', { name }) };
}

/**
 * 插件有问题时去哪处理：缺服务的去第一条链的根插件；没有根插件可去时，待配置与配置里有不合法的值的去它的配置区，其余去它的
 * 详情
 */
export function fixLink(
  instance: string,
  { lacking, unconfigured, invalid }: Pick<PluginRow, 'lacking' | 'unconfigured' | 'invalid'>,
  find: FindPlugin,
): Link {
  const root = lacking[0] && rootAction(lacking[0].root, find);
  if (root) return root;
  return unconfigured.length > 0 || invalid.length > 0
    ? { to: paths.plugin(instance, 'config'), label: tr('goConfigure') }
    : { to: paths.plugin(instance), label: tr('goResolve') };
}
