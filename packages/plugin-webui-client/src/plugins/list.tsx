import type { PluginListResponse } from '@aalis/api-webui';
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
import { getJson } from '../rest';

// 插件列表：整页取一份，插件登记表变了（plugins.changed）或每次管理连接建立后重取。插件区、各处的插件显示名、
// 「没有会话服务」与页面占位的去处都读它；没有装载的插件留下的配置段与没人引用的密钥随它一起取

type PluginList = Localized<PluginListResponse>;

/** GET /api/plugins 的一项（一个插件实例） */
export type PluginRow = PluginList['plugins'][number];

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
  leftovers: PluginList['leftovers'];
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
        const fetched = await getJson<'GET /api/plugins'>('/api/plugins', controller.signal);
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
export const labelOf = (row: Pick<PluginRow, 'name' | 'displayName'>): string => row.displayName || row.name;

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
