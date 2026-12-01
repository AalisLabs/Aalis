// ============================================================
// unmet.ts — 「缺」与「在等」的共享判据
//
// 每个 pending 插件此刻没有提供者的 required 服务，沿提供它的已装插件往下追，直到一个不是 pending 的插件或追不下去的
// 地方，那里就是根；正在关而没有失败的插件按 pending 往下追。根失败、停用、在运行却没在提供、没有已装的插件提供、互相等待
// 成环，是「缺」：要人处理；根在启动，是「在等」：它发布了就有。启动告警、诊断、管理页的插件列表与「需要处理」、终端界面的
// 欢迎行与市场的卸载闸都调这里，几处的判断与说法因此一致。
//
// 只收普通数据：插件状态快照（core 的 `plugins.getStatus()`）与按登记方聚起来的服务登记（`servicesBySeat` 造，读一遍
// core 的 `services`）。required 与 optional 按状态里 `uses` 每项的 kind 分。
// 有没有提供者看服务登记，只认 `liveSeats` 给的登记方（宿主的根与在运行、在激活的插件）的条目。往下追根时每个实例提供的
// 服务取它此刻登记着的并上它的包清单声明的：没在跑的插件没有登记着的条目时，只有包清单认得出它会提供什么；宿主在根上
// 提供的服务不在任何插件名下，只用来判有没有提供者。
// 说法是本包字典的文字对象，出口按读者语言渲染。
// ============================================================

import type { PluginStatusEntry, ServiceInfo } from '@aalis/core';
import { type TextRef, textClauses } from '@aalis/schema-i18n';
import { failureText } from './failure.js';
import { t } from './texts.js';

/** 服务登记按登记方聚起来：登记方（`seat`：宿主的根是空串，插件是它的实例 id）→ 它登记着的服务 → 条数 */
export type ServicesBySeat = ReadonlyMap<string, ReadonlyMap<string, number>>;

/** 把服务登记（core 的 `services`）按登记方聚起来，读一遍；判缺与数各实例在提供什么共用这一份 */
export function servicesBySeat(services: {
  names(): string[];
  inspect(name: string): ReadonlyArray<Pick<ServiceInfo, 'seat'>>;
}): ServicesBySeat {
  const bySeat = new Map<string, Map<string, number>>();
  for (const name of services.names()) {
    for (const { seat } of services.inspect(name)) {
      const counts = bySeat.get(seat) ?? new Map<string, number>();
      bySeat.set(seat, counts.set(name, (counts.get(name) ?? 0) + 1));
    }
  }
  return bySeat;
}

/**
 * 服务登记里条目算数的登记方：宿主的根（空串）与在运行、在激活的插件实例。正在关的插件（deactivating）从被定下要关到开始关
 * 之间，它登记的条目还在服务登记里，这些不算：core 判一个插件起不起得来时也不算被定下要关的提供者。判缺与卸载前算谁会断服务
 * 都按这一条认提供者
 */
export function liveSeats(status: readonly Pick<PluginStatusEntry, 'instanceId' | 'state'>[]): ReadonlySet<string> {
  return new Set(['', ...status.filter(p => p.state === 'active' || p.state === 'activating').map(p => p.instanceId)]);
}

/** 判据读的插件状态：core 插件状态快照里的这几项 */
type PluginStatus = Pick<PluginStatusEntry, 'name' | 'instanceId' | 'state' | 'uses' | 'error' | 'failure'>;

/** 往下追根时的插件：状态加上这个实例提供的服务（此刻登记着的并上它的包清单声明的） */
type PluginSnapshot = PluginStatus & { provides: readonly string[] };

/**
 * 一条链的根：
 * - `error`：根插件激活失败（含失败之后还在关的），`error` 是它的失败说明（{@link failureText}：挂了文字对象的取它，core 自己的
 *   失败按 code，其余是 core 的摘要；失败的原值不在这里）；
 * - `disabled`：根插件已停用；
 * - `starting`：根插件在启动（激活中，或它要的都在了、还没起；正在关、没有失败的也这样算）。只是在等，不算缺；
 * - `withdrawn`：根插件在运行，包清单声明了 `service`，此刻却没有登记着（一直没登记，或激活之后自己撤回了，例如模型
 *   全被删掉的模型插件）；
 * - `unprovided`：没有已装的插件在提供或声明要提供 `service`；
 * - `cycle`：几个插件互相等待成环，`instances` 是环上的插件，按等待的先后。
 */
export type UnmetRoot =
  | { kind: 'error'; instance: string; error?: string | TextRef }
  | { kind: 'disabled'; instance: string }
  | { kind: 'starting'; instance: string }
  | { kind: 'withdrawn'; instance: string; service: string }
  | { kind: 'unprovided'; service: string }
  | { kind: 'cycle'; instances: string[] };

/** 一个没满足的 required 服务与追到的根：沿一个提供它的插件往下追；没有插件提供它时根是 `unprovided`、链为空 */
export interface UnmetService {
  service: string;
  /** 从直接提供者往下追到根经过的插件实例；根是插件时最后一个就是它，没有提供者与成环时是走到那里之前的 */
  chain: string[];
  root: UnmetRoot;
}

/** 一个 pending 插件没满足的 required 服务 */
export interface UnmetDependencies {
  /** 缺：根失败、停用、在运行却没在提供、没有提供者或成环，要人处理 */
  lacking: UnmetService[];
  /** 在等：根在启动，它发布了就满足 */
  waiting: UnmetService[];
}

/**
 * 提供者自己就是根时的情形，service 是它该提供却没在提供的；pending 的要往下追，没有。正在关的：初始化失败的关完就是 error，
 * 此刻就按失败说；别的与 pending 一样往下追（重启、改配置、依赖没了的关完回到 pending 再起，停用、卸载的关完再按那时的状态说）
 */
function rootOf(provider: PluginSnapshot, service: string): UnmetRoot | undefined {
  const instance = provider.instanceId;
  switch (provider.state) {
    case 'deactivating':
    case 'error': {
      if (provider.state === 'deactivating' && provider.error === undefined) return undefined;
      const error = failureText(provider);
      return { kind: 'error', instance, ...(error !== undefined && { error }) };
    }
    case 'disabled':
      return { kind: 'disabled', instance };
    case 'activating':
      return { kind: 'starting', instance };
    case 'active':
      return { kind: 'withdrawn', instance, service };
    default:
      return undefined;
  }
}

/** 往下追的一段：从这里到根的插件与根 */
type Trace = Omit<UnmetService, 'service'>;

/**
 * 每个 pending 插件没满足的 required 服务，按实例 id。`status` 是插件状态快照，`bySeat` 是同一刻的服务登记
 * （{@link servicesBySeat}），`declared` 按插件名给它的包清单声明要提供的服务（读不到包清单时为 undefined，当作没有声明；
 * 宿主没有插件来源时什么都给不出，没有条目登记着的插件就认不出它会提供什么）
 */
export function unmetDependencies(
  status: readonly PluginStatus[],
  bySeat: ServicesBySeat,
  declared: (pluginName: string) => readonly string[] | undefined,
): Map<string, UnmetDependencies> {
  const live = liveSeats(status);
  const present = new Set([...bySeat].flatMap(([seat, counts]) => (live.has(seat) ? [...counts.keys()] : [])));
  const plugins: PluginSnapshot[] = status.map(entry => ({
    ...entry,
    provides: [...new Set([...(declared(entry.name) ?? []), ...(bySeat.get(entry.instanceId)?.keys() ?? [])])],
  }));
  const unsatisfied = (plugin: PluginSnapshot) => [
    ...new Set(plugin.uses.filter(use => use.kind === 'required' && !present.has(use.service)).map(use => use.service)),
  ];

  /** path：从起点追到这里经过的插件，再遇到其中一个就是成环 */
  const unmetOf = (plugin: PluginSnapshot, path: readonly string[]): UnmetDependencies => {
    const here = [...path, plugin.instanceId];
    const result: UnmetDependencies = { lacking: [], waiting: [] };
    for (const service of unsatisfied(plugin)) {
      const providers = plugins.filter(p => p.state !== 'disposed' && p.provides.includes(service));
      if (providers.length === 0) {
        result.lacking.push({ service, chain: [], root: { kind: 'unprovided', service } });
        continue;
      }
      // 有一个提供者只是在等，这个服务就是在等：它发布了就有；都不是才是缺，各提供者的根都列出来
      const traced = providers.map(provider => traceProvider(provider, service, here));
      const waits = traced.some(t => t.waits);
      const found = traced.filter(t => t.waits === waits).flatMap(t => t.traces.map(trace => ({ service, ...trace })));
      result[waits ? 'waiting' : 'lacking'].push(...found);
    }
    return result;
  };

  /** 一个提供者：它自己是根，或它也 pending、它缺的就是这条链往下的部分（它只是在等时取在等的部分） */
  const traceProvider = (
    provider: PluginSnapshot,
    service: string,
    path: readonly string[],
  ): { waits: boolean; traces: Trace[] } => {
    const id = provider.instanceId;
    const at = path.indexOf(id);
    if (at >= 0) return { waits: false, traces: [{ chain: [], root: { kind: 'cycle', instances: path.slice(at) } }] };
    const root = rootOf(provider, service);
    if (root) return { waits: root.kind === 'starting', traces: [{ chain: [id], root }] };
    const below = unmetOf(provider, path);
    const waits = below.lacking.length === 0;
    const rest = waits ? below.waiting : below.lacking;
    if (rest.length === 0) return { waits: true, traces: [{ chain: [id], root: { kind: 'starting', instance: id } }] };
    // 它缺的几样可能经同一条链追到同一个根（几个服务都由同一个插件提供），只算一条
    const traces = new Map(
      rest.map(({ chain, root }) => [JSON.stringify([chain, root]), { chain: [id, ...chain], root }]),
    );
    return { waits, traces: [...traces.values()] };
  };

  return new Map(plugins.filter(p => p.state === 'pending').map(p => [p.instanceId, unmetOf(p, [])]));
}

/** 一条链写成一句：缺的写链上的插件与根的情形，在等的写等待谁 */
function traceText({ chain, root }: Trace): TextRef {
  const path = chain.join(' → ');
  switch (root.kind) {
    case 'error':
      return t('failed', { path, reason: root.error ?? t('reasonInLog') });
    case 'disabled':
      return t('disabled', { path });
    case 'starting':
      return t('starting', { instance: root.instance });
    case 'withdrawn':
      return t('withdrawn', { path, service: root.service });
    case 'unprovided':
      return path ? t('unprovidedVia', { path, service: root.service }) : t('unprovided');
    case 'cycle':
      return path ? t('cycleVia', { path, instances: root.instances }) : t('cycle', { instances: root.instances });
  }
}

/**
 * 一个插件没满足的写成一句（启动告警、诊断与回执用）：缺的逐条写服务与链，在等的写等待谁，同一句只写一次，几句以分号相连。
 * 没有缺也没有在等时是空文字
 */
export function describeUnmet({ lacking, waiting }: UnmetDependencies): TextRef {
  const waits = new Map(waiting.map(traceText).map(text => [text.source, text]));
  return textClauses([
    ...lacking.map(unmet => t('lacking', { service: unmet.service, trace: traceText(unmet) })),
    ...waits.values(),
  ]);
}
