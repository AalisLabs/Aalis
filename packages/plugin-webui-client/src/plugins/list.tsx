import type { UnmetService } from '@aalis/api-doctor';
import type { PluginListItem, PluginListResponse } from '@aalis/api-webui';
import type { WireConfigSchema } from '@aalis/schema-config';
import type { Localized } from '@aalis/schema-i18n';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { FetchError } from '../components/FetchError';
import { useAdminRefresh, useConnection } from '../connection';
import { lower } from '../format';
import { tr } from '../language';
import { getJson, isRecord, issuesOf, strings } from '../rest';

// 插件列表：整页取一份，插件登记表变了（plugins.changed）或每次管理连接建立后重取。插件区、各处的插件显示名、
// 「没有会话服务」与页面占位的去处都读它；没有装载的插件留下的配置段与没人引用的密钥随它一起取

type PluginState = PluginListItem['state'];

const STATES: ReadonlySet<string> = new Set<PluginState>([
  'pending',
  'activating',
  'active',
  'deactivating',
  'disabled',
  'disposed',
  'error',
]);

type SelectionBasis = PluginListItem['serviceSelections'][string]['basis'];

const BASES: ReadonlySet<unknown> = new Set<SelectionBasis>(['plugin', 'global', 'rank']);

/** GET /api/plugins 的一项（一个插件实例）；未启动的原因（缺、在等、待配置）与配置里不合法的值照契约 */
export type PluginRow = Omit<Localized<PluginListItem>, 'self'> & { self?: boolean };

const isString = (value: unknown): value is string => typeof value === 'string';

const countsOf = (value: unknown): Record<string, number> =>
  isRecord(value)
    ? Object.fromEntries(
        Object.entries(value).filter((entry): entry is [string, number] => typeof entry[1] === 'number'),
      )
    : {};

const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

/** 根的字段按种类核；服务端比客户端新时的根这里不认识，只核有种类，写兜底的说明（见 status.ts 的 rootText） */
function rootOk(root: Record<string, unknown>): boolean {
  switch (root.kind) {
    case 'error':
      return isString(root.instance) && (root.error === undefined || isString(root.error));
    case 'disabled':
    case 'starting':
      return isString(root.instance);
    case 'withdrawn':
      return isString(root.instance) && isString(root.service);
    case 'unprovided':
      return isString(root.service);
    case 'cycle':
      return Array.isArray(root.instances) && root.instances.every(isString);
    default:
      return isString(root.kind);
  }
}

/**
 * 缺与在等的各条，插件列表与「需要处理」的插件项共用：形状不对时没有（插件列表整张不认，「需要处理」只丢这一项），
 * 免得画出半截的链；没给时是空的
 */
export function unmetOf(value: unknown): Localized<UnmetService>[] | undefined {
  if (value === undefined) return [];
  const ok =
    Array.isArray(value) &&
    value.every(
      item =>
        isRecord(item) &&
        isString(item.service) &&
        Array.isArray(item.chain) &&
        item.chain.every(isString) &&
        isRecord(item.root) &&
        rootOk(item.root),
    );
  return ok ? (value as Localized<UnmetService>[]) : undefined;
}

function parseRow(row: unknown): PluginRow {
  if (!isRecord(row) || typeof row.name !== 'string' || typeof row.instanceId !== 'string') {
    throw new Error(tr('pluginRowMalformed'));
  }
  if (typeof row.state !== 'string' || !STATES.has(row.state)) {
    throw new Error(tr('pluginStateUnknown', { instance: row.instanceId }));
  }
  const lacking = unmetOf(row.lacking);
  const waiting = unmetOf(row.waiting);
  if (!lacking || !waiting) throw new Error(tr('pluginUnmetUnknown', { instance: row.instanceId }));
  const extended = isRecord(row.extends) ? row.extends : undefined;
  return {
    name: row.name,
    instanceId: row.instanceId,
    displayName: text(row.displayName),
    version: text(row.version),
    subsystem: text(row.subsystem),
    state: row.state as PluginState,
    waitingFor: strings(row.waitingFor),
    error: text(row.error),
    self: row.self === true,
    reusable: row.reusable === true,
    declaredProvides: Array.isArray(row.declaredProvides) ? row.declaredProvides.filter(isString) : undefined,
    providing: countsOf(row.providing),
    requiredServices: strings(row.requiredServices),
    optionalServices: strings(row.optionalServices),
    servicePreferences: isRecord(row.servicePreferences)
      ? Object.fromEntries(
          Object.entries(row.servicePreferences).filter((entry): entry is [string, string] => isString(entry[1])),
        )
      : {},
    serviceSelections: isRecord(row.serviceSelections)
      ? Object.fromEntries(
          Object.entries(row.serviceSelections).flatMap(([name, value]) =>
            isRecord(value) && isString(value.contextId) && BASES.has(value.basis)
              ? [[name, { contextId: value.contextId, basis: value.basis as SelectionBasis }]]
              : [],
          ),
        )
      : {},
    lacking,
    waiting,
    unconfigured: strings(row.unconfigured),
    invalid: issuesOf(row.invalid),
    tools: strings(row.tools),
    commands: strings(row.commands),
    extends: extended && { events: strings(extended.events), hooks: strings(extended.hooks) },
    configSection: row.configSection === true,
    config: isRecord(row.config) ? row.config : {},
    configSchema: isRecord(row.configSchema) ? (row.configSchema as Localized<WireConfigSchema>) : undefined,
    defaultConfig: isRecord(row.defaultConfig) ? row.defaultConfig : {},
  };
}

/** 没有装载的插件留下的配置段：实例 id 与文档形态的配置 */
type Leftover = PluginListResponse['leftovers'][number];

const isLeftover = (item: unknown): item is Leftover =>
  isRecord(item) && typeof item.instanceId === 'string' && isRecord(item.config);

interface PluginList {
  plugins: PluginRow[];
  leftovers: Leftover[];
  unreferencedSecrets: string[];
  secretRefCounts: Record<string, number>;
}

/** 留下的段与没人引用的密钥形状不对的项丢掉 */
function parse(body: unknown): PluginList {
  if (!isRecord(body) || !Array.isArray(body.plugins)) throw new Error(tr('pluginsMalformed'));
  return {
    plugins: body.plugins.map(parseRow),
    leftovers: Array.isArray(body.leftovers) ? body.leftovers.filter(isLeftover) : [],
    unreferencedSecrets: strings(body.unreferencedSecrets),
    secretRefCounts: countsOf(body.secretRefCounts),
  };
}

export type UpdateResult = { ok: boolean; message: string; conflicts: string[] };

function useMarketState(adminVersion: number) {
  const [reloads, reload] = useReducer((n: number) => n + 1, 0);
  const version = adminVersion + reloads;
  const [updating, setUpdating] = useState(false);
  const [busy, setBusy] = useState<string>();
  const report = useRef<((result: UpdateResult) => void) | null>(null);
  return useMemo(() => ({ version, reload, updating, setUpdating, busy, setBusy, report }), [version, updating, busy]);
}

interface Plugins {
  instances: ReadonlyMap<string, { row: PluginRow; label: string }>;
  market: ReturnType<typeof useMarketState>;
  optionsVersion: number;
  refreshOptions(): void;
  /** 没取到之前为 undefined；重取失败时留着上一次的 */
  plugins?: readonly PluginRow[];
  /** 没有装载的插件留下的配置段；没取到之前为空，下两项同 */
  leftovers: readonly Leftover[];
  /** 密钥存储里没人引用的键 */
  unreferencedSecrets: readonly string[];
  /** 配置文档里每个密钥键被引用的处数 */
  secretRefCounts: Readonly<Record<string, number>>;
  error?: Error;
  /** 重取，等最新的一次取回或失败后落定（这次被后来的作废时接着等后来的） */
  refresh(): Promise<void>;
}

const Context = createContext<Plugins | undefined>(undefined);

export function usePlugins(): Plugins {
  const plugins = useContext(Context);
  if (!plugins) throw new Error(tr('pluginsOutsideProvider'));
  return plugins;
}

export function PluginsProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<Omit<PluginList, 'plugins'> & { plugins?: PluginRow[]; error?: Error }>({
    leftovers: [],
    unreferencedSecrets: [],
    secretRefCounts: {},
  });

  const instances = useMemo(
    () => new Map(state.plugins?.map(row => [row.instanceId, { row, label: labelOf(row) }])),
    [state.plugins],
  );
  const { adminVersion } = useConnection();
  const market = useMarketState(adminVersion);
  const [optionsVersion, refreshOptions] = useReducer(n => n + 1, 0);
  // 新的一次取数作废还在路上的上一次；等着的调用方接着等新的那次，落定时拿到的就是最新的列表
  const inflight = useRef<{ controller: AbortController; settled: Promise<void> }>(undefined);
  const load = useCallback(async (withOptions: boolean) => {
    inflight.current?.controller.abort();
    const controller = new AbortController();
    const settled = (async () => {
      try {
        const fetched = parse(await getJson('/api/plugins', controller.signal));
        if (!controller.signal.aborted) {
          setState(fetched);
          if (withOptions) refreshOptions();
        }
      } catch (error) {
        if (!controller.signal.aborted) setState(current => ({ ...current, error: error as Error }));
      }
    })();
    inflight.current = { controller, settled };
    let waited: Promise<void> | undefined;
    while (waited !== inflight.current.settled) {
      waited = inflight.current.settled;
      await waited;
    }
  }, []);

  const refresh = useCallback(() => load(true), [load]);
  useAdminRefresh('plugins.changed', refresh);
  useEffect(() => {
    // 挂载与管理连接建立时，动态选项由 useJson 同时读取。
    void load(false);
  }, [load, adminVersion]);
  useEffect(() => () => inflight.current?.controller.abort(), []);

  const value = useMemo(
    () => ({ ...state, refresh, optionsVersion, refreshOptions, market, instances }),
    [state, refresh, optionsVersion, market, instances],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

/** 会话协议的服务名（契约 api-session-protocol 的 sessionProtocol） */
export const SESSION_PROTOCOL = 'session-protocol';

/** 对话模型的服务名与对话能力（契约 api-llm 的 llm 服务与 LLMCapabilities.Chat） */
export const LLM = 'llm';
export const CHAT = 'chat';

/** 包管理的服务名（契约 api-package-manager 的 packageManager） */
export const PACKAGE_MANAGER = 'package-manager';

/** 检查点的服务名（契约 api-checkpoint 的 checkpoint） */
export const CHECKPOINT = 'checkpoint';

/**
 * 按服务名找负责它的插件实例（插件列表里的，不认插件名）：此刻在提供它的那个；没人在提供时是包清单声明要提供它的那个，
 * 没在跑的插件只有这样认得出。插件列表没取到或都没有时为 undefined
 */
export function useProvider(service: string): string | undefined {
  const { plugins } = usePlugins();
  return (
    plugins?.find(plugin => Object.hasOwn(plugin.providing, service)) ??
    plugins?.find(plugin => plugin.declaredProvides?.includes(service))
  )?.instanceId;
}

/** 提供这个界面的插件实例：界面自己的接口出了错，看它的日志；插件列表没取到时为 undefined */
const hostOf = (plugins: Plugins['plugins']) => plugins?.find(plugin => plugin.self)?.instanceId;

export function useHost(): string | undefined {
  return hostOf(usePlugins().plugins);
}

export function PluginListError({ inline }: { inline?: boolean }) {
  const { plugins, error, refresh } = usePlugins();
  if (!error) return null;
  return (
    <FetchError
      what={tr('pluginList')}
      error={error}
      retry={() => void refresh()}
      inline={inline}
      stale={inline && plugins !== undefined}
      source={inline ? hostOf(plugins) : undefined}
    />
  );
}

/** 市场的装卸更新没成时看谁的日志：npm 的输出与原因记在提供包管理服务的实例那里；没有它时请求错在提供界面的实例 */
export function usePackageManager(): string | undefined {
  const host = useHost();
  return useProvider(PACKAGE_MANAGER) ?? host;
}

/** 插件实例的显示名：显示名，没有时是包名 */
export const labelOf = (row: Pick<PluginRow, 'name' | 'displayName'>): string => row.displayName ?? row.name;

/**
 * 按名字找插件实例（全局搜索与插件树共用）：显示名或实例 id 里有 needle（去掉首尾空白、过了 lower 的搜索词）。实例 id 是
 * 包名或「包名:后缀」，按包名也找得到
 */
export const pluginMatches = (row: PluginRow, needle: string): boolean =>
  [labelOf(row), row.instanceId].some(text => lower(text).includes(needle));

/** 按实例找插件列表里的一行：链上的显示名与根插件的待配置项从它取；插件列表没取到时都找不到 */
export function useFindPlugin(): (instance: string) => PluginRow | undefined {
  const { instances } = usePlugins();
  return useCallback(instance => instances.get(instance)?.row, [instances]);
}
