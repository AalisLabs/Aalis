// ----- 管理面 REST -----
//
// webui-server 的全部 HTTP 路由，第三方前端照它实现。路由表的键是「方法 路径」，路径照 webui-server 登记的写法：`:name` 是一段
// 路径参数（要 encodeURIComponent），`{*path}` 是其后的任意多段。回 JSON 的在 WebuiRestRoutes，写请求（query 是查询参数，
// body 是请求体）与 2xx 时的回应；回文件或页面的在 WebuiFileRoutes，写请求与 2xx 时的响应头。失败一律回 4xx 或 5xx 与
// ErrorResponse。WebSocket 端点 /session（会话协议，见 api-session-protocol）与 /admin（管理面推送，见 index.ts）不在这里。
// 服务端按这里的类型约束自己的回应，测试核对实际的回应与它对得上。
//
// 不要登录的只有 /api/auth/ 下的四条与 /frames/、/webpages/ 下的文件；其余要登录（cookie），没登录的 /api/ 请求回 401，页面回登录页。
// 改状态的请求（非 GET）另校验来源：带 Origin 的要与本服务同源。登记表里没有的 /api/ 路径回 404 与 ErrorResponse。
//
// 回应里给人看的文字按全局层的语言（读者是 owner 自己，不看浏览器的语言），日期与时间按服务进程的时区。这里的回应类型
// 写的是服务端交出的形状，文字可以是文字对象（schema-i18n 的 TextRef），发出前一律渲染成字符串：线上的形状是 Localized<…>，
// 路由的见 WebuiRestResponse。

import type {} from '@aalis/api-contributions'; // declaration merging 锚点（下方 ContributionPointMap 增强）
import type { InstallResult, UninstallOptions, UpdateResult, UpdateTarget } from '@aalis/api-package-manager';
import type { PlatformConnection } from '@aalis/api-platform';
import type { PluginState } from '@aalis/core';
import type { ConfigSchema, WireConfigSchema } from '@aalis/schema-config';
import type { Localized, TextRef } from '@aalis/schema-i18n';
import type { LogEntry } from '@aalis/schema-log';
import type { DepOrigin } from '@aalis/util-dep-spec';
import type { FrameTexts } from './frame.js';
import type { AttentionItem, ConfigIssueView, ExtendDeclaration, LogFilter, PluginBlockers } from './index.js';
import type { LayoutOperation, LayoutRecords, PageDataByType, PageRef, PageView } from './page.js';
import type { PluginTheme } from './theme.js';

// ----- 共用 -----

/** 失败的回应（4xx、5xx） */
export interface ErrorResponse {
  error: string | TextRef;
  /** 输入没过校验时逐项列出 */
  issues?: ConfigIssueView[];
  /** 改动已在运行态生效，只是没写进配置文件 */
  applied?: true;
}

export interface OkResponse {
  ok: true;
}

/** 管理动作的回执：message 写做成了什么，动作之后插件没落在预期状态（激活失败、在等依赖等）时也写在这里 */
export interface MessageResponse extends OkResponse {
  message: string | TextRef;
}

// ----- 认证 -----

export interface LoginRequest {
  token: string;
}

export interface AuthStatusResponse {
  authed: boolean;
}

/**
 * 登录口令（持有它就能以 owner 身份登录）与口令模式：ephemeral 每次启动随机生成，persist 随机生成后存起来、重启沿用，fixed 是
 * 配置里写定的
 */
export interface TokenResponse {
  token: string;
  mode: 'ephemeral' | 'persist' | 'fixed';
}

/** 改成固定口令：去掉两头的空白之后至少 32 个字符 */
export interface FixedTokenRequest {
  token: string;
}

// ----- 插件 -----

/** GET /api/plugins 的一项：一个插件实例；未启动的原因与配置里不合法的值见 PluginBlockers */
export interface PluginListItem extends PluginBlockers {
  /** 插件包名：同一插件的几个实例按它合在一起 */
  name: string;
  instanceId: string;
  displayName?: string | TextRef;
  /** 插件声明的子系统，没声明的不给；组名与顺序见 DEFAULT_SUBSYSTEM_METADATA */
  subsystem?: string;
  /** 已装的包的版本，本地查不到的不给 */
  version?: string;
  state: PluginState;
  /** 只在正在关（deactivating）时有：它还在等的别的激活的 id（插件的实例 id，宿主的根是 root），空数组是在等它自己的初始化、撤回或清理（core 插件状态的 waitingFor） */
  waitingFor?: string[];
  /** 失败的说明（api-doctor 的 failureText） */
  error?: string | TextRef;
  /** 提供这个界面：不能从界面停用或卸载 */
  self?: true;
  /**
   * 它的包清单（package.json 的 `aalis.service.provides`）声明要提供的服务。读不到包清单时没有：宿主没有插件来源，
   * 或这个插件不是经插件来源加载的
   */
  declaredProvides?: string[];
  /**
   * 此刻实际在提供的服务：服务名 → 这个实例在服务登记里的条数（同一个服务可以登记几条，如模型插件每个模型一条）。只数在运行、
   * 在激活的实例，与判缺同一条（core 的 liveSeats）：被拿下之后、关到撤回之前，它的条目还在服务登记里，这里为空
   */
  providing: Record<string, number>;
  requiredServices: string[];
  optionalServices: string[];
  /** 本插件偏好（用户设的、只对这个实例生效）：服务名 → 偏好的提供者（contextId），只列它声明了的、设了的服务 */
  servicePreferences: Record<string, string>;
  /**
   * 它声明的服务此刻各落到哪一家、依据是什么，只列选得到的。依据由服务端拿选中的那一家与偏好比出来：
   * 是它的本插件偏好指向的（plugin）、全局偏好指向的（global），或都不是、按优先级与位次（rank）
   */
  serviceSelections: Record<string, { contextId: string; basis: 'plugin' | 'global' | 'rank' }>;
  tools: string[];
  commands: string[];
  reusable: boolean;
  extends?: ExtendDeclaration;
  /** 配置文件里有这个实例的配置段（空段也算）：市场卸载时「同时删除配置」看它；宿主不提供配置文档时为 false */
  configSection: boolean;
  /** 配置文档里这一段：密钥字段上是引用 `{ $secret }`；宿主不提供配置文档时是运行态配置，去掉密钥字段 */
  config: Record<string, unknown>;
  /** 插件的 configSchema 经 JSON 下发：带 session 声明，没有函数成员（validate、fromText、toText） */
  configSchema?: WireConfigSchema;
  defaultConfig: Record<string, unknown>;
}

export interface PluginListResponse {
  plugins: PluginListItem[];
  /**
   * 配置文档里没有装载的插件留下的段：实例与它的模块都没登记，插件来源也没说这个包装着却加载失败。config 是文档形态，密钥字段上
   * 是引用
   */
  leftovers: Array<{ instanceId: string; config: Record<string, unknown> }>;
  /** 密钥存储里没有被任何配置段引用的键，只有键名 */
  unreferencedSecrets: string[];
  /** 密钥键 → 配置文档里引用它的处数 */
  secretRefCounts: Record<string, number>;
}

/** 插件配置的部分更新：提交的顶层键整键替换，值为 null 的视为删除 */
export interface PluginConfigRequest {
  config: Record<string, unknown>;
}

export interface PluginConfigResponse extends MessageResponse {
  /** 本次提交里裁掉的未声明字段 */
  ignored: string[];
  /** 配置文档里原有、随这次写回删掉的未声明字段 */
  removed: string[];
}

export interface InstanceCreateRequest {
  /** 实例 id 是 `<插件名>:<suffix>`：字母、数字、下划线与连字符 */
  suffix: string;
  config?: Record<string, unknown>;
}

export interface InstanceCreateResponse extends MessageResponse {
  instanceId: string;
  ignored: string[];
}

export interface PluginScanResponse extends MessageResponse {
  /** 新加载的插件 */
  loaded: string[];
}

// ----- 宿主配置与服务 -----

export interface HostConfigResponse {
  /** 配置文档里写了的核心键 */
  config: Record<string, unknown>;
  /** 核心键的 schema */
  schema: ConfigSchema;
  /** 要重启才生效的键 */
  restartKeys: string[];
  /** 数据目录，宿主不提供路径时没有 */
  dataDir?: string;
}

/** 核心键 → 新值，null 回到默认；只收核心键 */
export type HostConfigRequest = Record<string, unknown>;

export interface HostConfigSaved extends MessageResponse {
  /** 改了的键里有要重启才生效的 */
  restartNeeded: boolean;
}

export interface ServiceProviderView {
  /** 提供者的插件实例 id，宿主自己提供的是 `root` */
  contextId: string;
  displayName?: string | TextRef;
  label?: string | TextRef;
  priority: number;
  exclusive: boolean;
}

export interface ServiceListResponse {
  /** 服务名 → 提供者（按偏好、优先级、位次排好，第一个就是正在用的）与偏好的提供者 */
  services: Record<string, { providers: ServiceProviderView[]; preferred: string | null }>;
}

export interface PreferRequest {
  contextId: string;
}

// ----- 运行状况、日志与主题 -----

/** 「需要处理」：插件故障在前，其后是提示，各按先后 */
export interface AttentionResponse {
  items: AttentionItem[];
}

export interface PlatformStatus {
  adapterName: string;
  platform: string;
  /** 适配器所在的插件实例 */
  contextId: string;
  connections: PlatformConnection[];
}

export interface PlatformListResponse {
  platforms: PlatformStatus[];
}

/** 日志历史的查询参数：筛选（与 /admin 的订阅同一份）与条数（默认 200，上限 5000） */
export interface LogQuery extends LogFilter {
  limit?: number;
}

/** GET /api/themes：插件此刻提供的主题，按全局键排 */
export interface PluginThemesResponse {
  themes: PluginTheme[];
}

// ----- 可选项与模型 -----

/**
 * 一个可选项：default 标没设时生效的那一项；description 是写在选项下面的一行说明（如工具分组的概述）。
 *
 * members 是通用字段：任何「选几组、每组带一批东西」的多选（如工具分组）都按它交，界面不认来源、不认插件
 */
export interface OptionDetail {
  value: string;
  label: string | TextRef;
  default?: true;
  description?: string | TextRef;
  /** 选上这一项会带上哪些成员的名字：界面在这一项下面写「包含 N 项」、点开列出；没有成员时不交 */
  members?: string[];
  /**
   * 多选里这一项代表其余全部（含以后才出现的项，如工具分组的 *）：选着它时界面把各项都显示为选上，取消别的一项存其余各项，
   * 取消它即全不选
   */
  all?: true;
  /**
   * 多选里这一项所属的一组（如平台之下的各类型），同组的项排在一起：界面把它们缩进列在组名下，组名那一格三态（全选、部分选、
   * 全不选），点它把组里现有的各项全选或全不选。组只是界面上的快捷，存的仍是各项；写取值时这一项写「组名（项名）」
   */
  group?: { id: string; label: string | TextRef };
}

/**
 * `webui:options` 贡献点的 spec：一个可选项来源。id 是来源名，即配置字段的 dynamicOptions；list 收字段依赖的那一项的
 * 生效值（GET /api/models/:service 的 dependency，原样转交），给出可选项。同一个来源名有几家交付时取全局键最前的
 */
export interface OptionsContribution {
  id: string;
  list(dependency?: string): OptionItem[] | Promise<OptionItem[]>;
}

/** 可选项来源给的一项：value 是存进配置的值 */
export type OptionItem = Pick<OptionDetail, 'value' | 'label' | 'description' | 'members' | 'all' | 'group'>;

declare module '@aalis/api-contributions' {
  interface ContributionPointMap {
    'webui:options': OptionsContribution;
  }
}

/**
 * 可选项来源的回应：models 是取值，details 是带名字的可选项（有它时按它画），labels 是不在可选项里的取值的名字
 * （深度思考的档位：换了模型以后存着的档位不在可选项里，界面按它写名字）
 */
export interface OptionsResponse {
  models: string[];
  details?: OptionDetail[];
  labels?: Record<string, string | TextRef>;
}

/** 一个模型：contextId 是提供它的插件实例，llm-ref 的取值 `{ provider, model }` 认的是它 */
export interface LLMModelEntry {
  model: string;
  /** 显示名 */
  provider: string | TextRef;
  contextId: string;
  capabilities: string[];
}

/** 模型服务（llm）的回应 */
export interface LLMModelsResponse {
  providers: LLMModelEntry[];
}

export interface ModelRefreshResponse extends OkResponse {
  added: string[];
  removed: string[];
  total: number;
}

// ----- 页面与布局 -----

export interface PageListResponse {
  /** 按位置内的 order、实例、key 排好 */
  pages: PageView[];
}

export interface PanelPagesResponse {
  pages: PageRef[];
}

/** 声明式页面一个组件的数据，按组件种类 */
export interface PageDataResponse<T extends keyof PageDataByType = keyof PageDataByType> {
  data: PageDataByType[T];
}

/** 插件前端一个数据源的数据：数据源返回的值 */
export interface FrameDataResponse {
  data: unknown;
}

/**
 * 数据路由的查询参数：sessionId 给会话面板，rowKey 给详情里的组件；插件前端的数据源另收 input（JSON 字符串，声明了输入的
 * 数据源才收）。只收用得上的键，多出或缺了都拒收
 */
export interface PageDataQuery {
  sessionId?: string;
  rowKey?: string;
  input?: string;
}

/** 只收这三个键：sessionId 给会话面板，rowKey 给行动作（插件前端没有），input 给声明了输入的动作；多出或缺了都拒收 */
export interface PageActionRequest {
  sessionId?: string;
  rowKey?: string;
  input?: Record<string, unknown>;
}

export interface PageActionResponse {
  /** 处理函数给的一句结果 */
  message?: string | TextRef;
}

/** 点开的网页：src 是框架的地址 `/webpages/<token>/index.html`，token 用来关掉它 */
export interface WebpageOpenResponse {
  token: string;
  src: string;
}

// ----- 市场 -----

/**
 * 组件类别：plugin 可装卸，api 与 schema 只读，interface 是客户端（网页前端与终端客户端），util 是工具库；core（内核）与
 * runtime（工具链）只有本地装着的
 */
export type PackageCategory = 'plugin' | 'api' | 'schema' | 'interface' | 'util' | 'core' | 'runtime';

export interface MarketplacePackage {
  name: string;
  /**
   * 显示名（package.json 顶层的 `displayName`），界面有它时写它、没有时写包名：已装的取本地这份，没装的取 version 那一版；
   * 都没写或不是非空字符串时没有。只是一个字符串，不随读者的语言换
   */
  displayName?: string;
  /** 安装源上按所选渠道选出的那一版（默认档是 latest 标签指的那一版，可能带预发布号），查不到为空串；不是本地已装的版本 */
  version: string;
  description: string;
  author?: string;
  installed: boolean;
  /** 本地已装的版本 */
  resolved?: string;
  /** 根 package.json 里的依赖声明，未装或不是直接依赖时没有 */
  request?: string;
  /** 本地这份从哪来，未装时没有 */
  origin?: DepOrigin;
  /** 此刻能否经市场更新：来源是 registry，且 version 严格新于本地。界面直接用它，不自己比版本 */
  updatable: boolean;
  /** `@aalis/` 下的包 */
  official: boolean;
  category: PackageCategory;
  /**
   * 声明提供的服务（package.json 的 `aalis.service.provides`），市场按服务搜靠它：已装的取本地这份（与本地版本对得上），
   * 没装的取 version 那一版；都查不到或没声明时为空
   */
  provides: string[];
  /** 关键词，去掉了类型词 */
  keywords?: string[];
  /** 月下载量 */
  downloads?: number;
  /** 最近更新时间（ISO） */
  updated?: string;
  /** npm 的综合评分，只用来排序 */
  score?: number;
  /** npm 标记的不安全包 */
  insecure?: boolean;
  license?: string;
  links?: { npm?: string; homepage?: string; repository?: string };
}

export interface MarketplaceUpdatesResponse {
  targets: Array<{
    name: string;
    from: string;
    version: string;
    /** 类别，与市场列表上的一致：界面按它判断选没选内核或工具链 */
    category: PackageCategory;
  }>;
}

export interface MarketplaceResponse {
  packages: MarketplacePackage[];
  total?: number;
  page?: number;
  pageSize?: number;
  /** 检索源或安装源查不到时的说明 */
  warning?: string | TextRef;
}

export interface DependencyGraphResponse {
  /** 它依赖的、本机还没有的 `@aalis/` 包，装它时一并装上：沿依赖往下找，找到本机没有的包为止 */
  missing: string[];
  /** 依赖它的已装包，沿依赖往上找 */
  dependents: string[];
  /** 它要用的服务由谁提供（宿主提供的写「宿主」，没人提供为 null），与它的包清单声明要提供的服务 */
  services: { required: Array<{ service: string; providedBy: string | TextRef | null }>; provides: string[] };
  /** 卸载它会断掉服务的插件 */
  serviceDependents: string[];
}

type MarketChannel = 'stable' | 'beta' | 'prerelease';

/** 指定安装版本时，服务端按所给渠道核对版本 */
export type PackageRequest = { name: string } & (
  | { version?: never; channel?: MarketChannel }
  | { version: string; channel: MarketChannel }
);

/** 卸载：removeConfig 不给为 false，配置段与密钥留着 */
export interface UninstallRequest extends UninstallOptions {
  name: string;
}

export interface UpdateRequest {
  targets: UpdateTarget[];
  channel?: MarketChannel;
}

// ----- 多语言 -----

/**
 * GET /api/i18n/languages：界面的语言与时区。languages 是有文字可用的语言（i18n 服务的 languages()），供可选项与第三方客户端
 * 用，每项的形状同 api-i18n 的 LanguageInfo（tag 是规范化的语言标签，name 是该语言的自称），第一方前端只读 chain 与 timeZone；
 * chain 是全局层的语言链（i18n 的 chainOf({ host: true })），界面的文字按它渲染，数字、日期与排序
 * 按渲染时选中的语言；timeZone 是服务进程的时区，界面的时间按它。i18n 缺席时 languages 与 chain 为空，timeZone 照给
 */
export interface I18nLanguagesResponse {
  languages: Array<{ tag: string; name: string }>;
  chain: string[];
  timeZone: string;
}

/** 界面的语言：GET /api/i18n/languages 的 chain 与 timeZone */
export type PageLanguage = Pick<I18nLanguagesResponse, 'chain' | 'timeZone'>;

/**
 * 前端入口里写好的界面语言：SPA 兜底发 index.html 时在 `</head>` 前放一个 id 为它的 application/json 块，内容是
 * {@link PageLanguage}，前端首帧按它画，不等一次往返。直接打开 /index.html、开发模式等没有这一块时，前端取
 * GET /api/i18n/languages，取到之前按原文
 */
export const PAGE_LANGUAGE_ID = 'aalis-language';

/** 语言包给的一条译文：from 是翻译时原文模板的指纹 */
export interface PackedText {
  language: string;
  text: string;
  from: string;
}

/**
 * GET /api/i18n/messages：语言包给这些 ns 补的译文，供前端自带的字典用。entries 是 ns → 键 → 各语言包给的
 * （同一语言按交付的先后，取先），只留全局层的语言链用得上的语言（与链里某种的语言相同的，以及 en）；没有的 ns 不列。
 * 前端照它建语言包索引（schema-i18n 的 PackIndex）交给 resolveText，取舍（只补缺、指纹）在那里做。i18n 缺席时为空
 */
export interface I18nMessagesResponse {
  entries: Record<string, Record<string, PackedText[]>>;
}

// ----- 路由表 -----

/** 回 JSON 的路由 */
export interface WebuiRestRoutes {
  'POST /api/auth/login': { body: LoginRequest; response: OkResponse };
  'GET /api/auth/status': { response: AuthStatusResponse };
  'POST /api/auth/logout': { response: OkResponse };
  /** 看口令（要登录） */
  'GET /api/auth/token': { response: TokenResponse };
  /**
   * 换成新的随机口令，交回它：ephemeral 与 persist 模式当场换（persist 的先存起来，存不进去回 500、不换）；fixed 模式的口令在
   * 配置里，回 409。换了之后旧口令立即失效，开着的连接全部断开，要用新口令重新登录
   */
  'POST /api/auth/token/regenerate': { response: TokenResponse };
  /**
   * 改成固定口令，交回它：写进配置（模式改成 fixed），按新配置重新起服务，旧口令立即失效、开着的连接全部断开。不够长回 400，
   * 配置文档不在回 503
   */
  'POST /api/auth/token/fixed': { body: FixedTokenRequest; response: TokenResponse };

  'GET /api/plugins': { response: PluginListResponse };
  'PUT /api/plugins/:name/config': { body: PluginConfigRequest; response: PluginConfigResponse };
  'POST /api/plugins/:name/enable': { response: MessageResponse };
  'POST /api/plugins/:name/disable': { response: MessageResponse };
  'POST /api/plugins/:name/reload': { response: MessageResponse };
  'POST /api/plugins/scan': { response: PluginScanResponse };
  'POST /api/plugins/:name/instances': { body: InstanceCreateRequest; response: InstanceCreateResponse };
  'DELETE /api/plugins/:instanceId/instance': { response: MessageResponse };
  /** 删掉留下的段与它的停用标记并落盘；落盘之后只有它引用、别处没再引用的密钥随之删掉 */
  'DELETE /api/plugins/:instanceId/leftover': { response: MessageResponse };
  /** 删掉密钥存储里一个没人引用的键，落盘之后删掉 */
  'DELETE /api/secrets/:key': { response: MessageResponse };
  /** 本插件偏好：只对这个实例生效，校验、持久化与回应同全局偏好的两条 */
  'POST /api/plugins/:instanceId/services/:name/prefer': { body: PreferRequest; response: OkResponse };
  'DELETE /api/plugins/:instanceId/services/:name/prefer': { response: OkResponse };

  'GET /api/config': { response: HostConfigResponse };
  'PUT /api/config': { body: HostConfigRequest; response: HostConfigSaved };
  'POST /api/restart': { response: MessageResponse };
  'GET /api/services': { response: ServiceListResponse };
  'POST /api/services/:name/prefer': { body: PreferRequest; response: OkResponse };
  'DELETE /api/services/:name/prefer': { response: OkResponse };

  'GET /api/attention': { response: AttentionResponse };
  'GET /api/platforms': { response: PlatformListResponse };
  'GET /api/logs/tail': { query: LogQuery; response: LogEntry[] };
  /** 往前翻：seq 比 before 小的最后 limit 条 */
  'GET /api/logs/range': { query: LogQuery & { before: number }; response: LogEntry[] };
  'GET /api/themes': { response: PluginThemesResponse };

  /**
   * 按来源取可选项：先找贡献点 webui:options 里同名的来源（dependency 原样交给它），回 `{ models, details }`；没有时
   * llm 回模型；toolGroups 与 llm-thinking 由宿主回答：toolGroups 是已登记的分组与工具上出现过的分组的并集，有工具的
   * 分组带组内工具的名字；llm-thinking 收 dependency（条目 id
   * `<提供者实例 id>/<模型 id>`，没带时回空的可选项）；其余服务合并各提供者的 listModels()，回 `{ models }`
   */
  'GET /api/models/:service': { query: { dependency?: string }; response: LLMModelsResponse | OptionsResponse };
  /** :contextId 是提供者的插件实例，与模型的 contextId 相同 */
  'POST /api/llm-providers/:contextId/refresh': { response: ModelRefreshResponse };

  'GET /api/i18n/languages': { response: I18nLanguagesResponse };
  /** ns 以逗号分隔 */
  'GET /api/i18n/messages': { query: { ns: string }; response: I18nMessagesResponse };

  'GET /api/pages': { response: PageListResponse };
  'GET /api/session-pages': { query: { sessionId: string }; response: PanelPagesResponse };
  /** 这一页所属插件的字典，插件前端的宿主随 init 交给框架 */
  'GET /api/pages/:instance/:pageKey/texts': { response: FrameTexts };
  'GET /api/pages/:instance/:pageKey/data/:componentId': {
    query: PageDataQuery;
    response: PageDataResponse | FrameDataResponse;
  };
  'POST /api/pages/:instance/:pageKey/actions/:action': { body: PageActionRequest; response: PageActionResponse };
  /** 点开一个网页组件：发一个随机地址，这个组件上一次的随即失效 */
  'POST /api/pages/:instance/:pageKey/webpages/:componentId': {
    body: Pick<PageDataQuery, 'sessionId' | 'rowKey'>;
    response: WebpageOpenResponse;
  };
  /** 关掉点开的网页，地址失效；已经失效的照样回 ok */
  'DELETE /api/webpages/:token': { response: OkResponse };
  'GET /api/layout': { response: LayoutRecords };
  'POST /api/layout': { body: LayoutOperation; response: LayoutRecords };

  'GET /api/marketplace': {
    query: {
      q?: string;
      channel?: string;
      page?: string;
      kind?: string;
      status?: string;
      publisher?: string;
      fresh?: string;
    };
    response: MarketplaceResponse;
  };
  'GET /api/marketplace/updates': { query: { channel?: string }; response: MarketplaceUpdatesResponse };
  'GET /api/marketplace/versions': {
    query: { name: string; channel?: string };
    response: {
      versions: Array<{
        version: string;
        maturity: 'stable' | 'rc' | 'beta' | 'alpha' | 'other';
        upgradable: boolean;
        /** 源上没有记录时没有 */
        publishedAt?: string;
        dependencies: Record<string, string>;
        peerDependencies: Record<string, string>;
        optionalDependencies: Record<string, string>;
        service?: { required: string[]; optional: string[]; provides: string[] };
      }>;
      installed?: string;
    };
  };
  /**
   * 包根目录的 README：不给 version、或给的就是本机已装的那一版时读本机这份，别的版本从安装源的压缩包里取。没有 README 时两样都
   * 没有；太长的只给开头一段，带 truncated
   */
  'GET /api/marketplace/readme': {
    query: { name: string; version?: string };
    response: { markdown?: string; truncated?: true };
  };
  'GET /api/marketplace/depgraph': { query: { name: string; version?: string }; response: DependencyGraphResponse };
  /** 包管理拒绝时也回 200，ok 为 false、message 写原因 */
  'POST /api/marketplace/install': { body: PackageRequest; response: InstallResult };
  'POST /api/marketplace/uninstall': { body: UninstallRequest; response: { ok: boolean; message: string | TextRef } };
  /** 整批更新，成功时由 restarting 指明进程是否重启 */
  'POST /api/marketplace/update': { body: UpdateRequest; response: UpdateResult };
}

/** 下载的文件：一律当附件，不在 WebUI 的源里内联；带长度，界面据它决定能不能预览 */
interface AttachmentHeaders {
  'content-type': 'application/octet-stream';
  'content-disposition': `attachment; ${string}`;
  'content-length': `${number}`;
  'x-content-type-options': 'nosniff';
  'content-security-policy': string;
}

/** 插件前端的文件：框架 CSP 的脚本只认这一页的目录与公用目录 */
interface FrameFileHeaders {
  'content-type': string;
  'content-length': `${number}`;
  'content-security-policy': `sandbox allow-scripts; ${string}`;
  'x-content-type-options': 'nosniff';
  'referrer-policy': 'no-referrer';
  'access-control-allow-origin': '*';
  'cache-control': 'no-cache';
}

/** 网页组件的文件：不可信，CSP 不许联网；CSP 管不到的 WebRTC、预连接与重定向由 connection-allowlist 管（浏览器认得它时） */
interface WebpageFileHeaders {
  'content-type': string;
  'content-length': `${number}`;
  'content-security-policy': `sandbox allow-scripts; default-src 'none'; ${string}`;
  'connection-allowlist': '(response-origin)';
  'x-dns-prefetch-control': 'off';
  'x-content-type-options': 'nosniff';
  'referrer-policy': 'no-referrer';
  'access-control-allow-origin': '*';
  'cache-control': 'no-store';
}

/** WebUI 自己的页面与脚本：带文档级 CSP */
interface DocumentHeaders<T extends string> {
  'content-type': `${T}; charset=utf-8`;
  'content-length': `${number}`;
  'content-security-policy': string;
}

/**
 * 取 GET /api/proxy/image 要带的请求头，值不限。这条路由会替来的人对外发请求，而它的地址写在哪里浏览器都会照着去取：消息里的
 * 图片、图自带的样式、同一台机器别的端口上的网页，都带着登录 cookie。自定义的请求头只有前端自己的代码带得上
 */
export const IMAGE_PROXY_HEADER = 'x-aalis-image-proxy';

/** 回文件或页面的路由：写请求与 2xx 时的响应头（小写，不含 Date、ETag 这类传输层的头） */
export interface WebuiFileRoutes {
  'GET /api/auth/login.js': { headers: DocumentHeaders<'application/javascript'> };
  /** 句柄由会话服务签发，绑定会话 */
  'GET /api/session-file': { query: { sessionId: string; handle: string }; headers: AttachmentHeaders };
  /** 句柄是页面数据里的 FileCell.handle */
  'GET /api/page-file': { query: { handle: string }; headers: AttachmentHeaders };
  /** 存储地址上的图片、视频与音频，按文件头判定类型 */
  'GET /api/media': {
    query: { uri: string };
    headers: {
      'content-type': `${'image' | 'video' | 'audio'}/${string}`;
      'content-disposition': 'inline';
      'content-length': `${number}`;
      'x-content-type-options': 'nosniff';
      'content-security-policy': "sandbox; default-src 'none'";
      'cache-control': 'private, max-age=3600';
    };
  };
  /** 代为取外站的图片：要带请求头 {@link IMAGE_PROXY_HEADER}，不带的回 403 */
  'GET /api/proxy/image': {
    query: { url: string };
    headers: {
      'content-type': `image/${string}`;
      'x-content-type-options': 'nosniff';
      'content-security-policy': 'sandbox';
      'cache-control': 'private, max-age=86400';
    };
  };
  /** 插件前端的文件：token 取自 FramePageView.frame.src；只收 GET 与 HEAD */
  'GET /frames/:token/{*path}': { headers: FrameFileHeaders };
  /** 宿主给框架的助手 */
  'GET /frames/_base/frame.js': { headers: FrameFileHeaders };
  /** 宿主给框架的样式基线 */
  'GET /frames/_base/frame.css': { headers: FrameFileHeaders };
  /** 助手导入的 schema-i18n（随 api-webui 带的一份构建产物） */
  'GET /frames/_base/schema-i18n/{*path}': { headers: FrameFileHeaders };
  /** 网页组件的文件：token 取自点开时的回应；只收 GET 与 HEAD，单独在标签页里打开的回 404 */
  'GET /webpages/:token/{*path}': { headers: WebpageFileHeaders };
  /** 换前端的恢复页：任何前端卡住时都能在这里切回 */
  'GET /__clients': { headers: DocumentHeaders<'text/html'> };
  'GET /__clients.js': { headers: DocumentHeaders<'application/javascript'> };
  /** 其余 GET：活跃前端的 index.html（前端自己的路由），每次再验证；/assets/ 下没有的文件回 404 */
  'GET /{*path}': { headers: DocumentHeaders<'text/html'> & { 'cache-control': 'public, max-age=0' } };
}

/** 一条 JSON 路由 2xx 时线上的回应：文字对象已按读者语言渲染成字符串 */
export type WebuiRestResponse<K extends keyof WebuiRestRoutes> = Localized<WebuiRestRoutes[K]['response']>;
