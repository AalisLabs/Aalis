// ----- WebUI 服务接口 -----
//
// WebUI 服务契约、页面与提示的登记门面（页面契约见 page.ts，插件前端的消息通道见 frame.ts）、管理面推送（/admin）的
// 事件类型、管理面 REST（rest.ts）、主题的令牌表与文件格式（theme.ts），以及服务描述符。

import type { UnmetService } from '@aalis/api-doctor';
import type { PluginState } from '@aalis/core';
import { defineService } from '@aalis/core';
import type { SchemaIssue } from '@aalis/schema-config';
import type { TextRef } from '@aalis/schema-i18n';
import type { LogEntry, LogLevel } from '@aalis/schema-log';
import type { Notice, NoticeHandle, PageDefinition, PageHandle, PagePlacement } from './page.js';
import { t } from './texts.js';

/**
 * WebUI 服务 —— Web 管理后台
 *
 * 负责启动 HTTP 服务器，提供 REST API（插件管理、配置、页面等）与 WebSocket（会话协议、管理面推送），
 * 同时托管前端静态文件。
 *
 * 第三方可替换整个实现或仅替换前端部分。插件不直接调登记方法，经绑定接口
 * {@link BoundWebui} 的 definePage 与 notify 登记，归属与撤回由门面管。
 */
export interface WebUIService {
  /** HTTP 服务实际监听的端口（配置为 0 时是系统挑的那个）；还没开始监听、监听没成时为 undefined */
  getPort(): number | undefined;
  /** 获取 HTTP 服务监听地址 */
  getHost(): string;
  /**
   * 登记一个页面，归属插件实例 instance；同一实例同一 key 再登记就是替换。按质量门槛校验（见 PageDefinition），
   * 不过就不登记并记一条错误日志。返回撤回，只撤这一次登记
   */
  addPage(page: PageDefinition, instance: string): () => void;
  /** 页面数据变了：推给打开着它的界面，按实例、页面、组件与会话合并短时间内的连发 */
  invalidate(instance: string, pageKey: string, componentId?: string, sessionId?: string): void;
  /**
   * 登记一条提示，归属插件实例 instance；同一实例同一 id 再登记就是替换。open 指向的不是本实例位置为 plugin 或
   * settings 的页面时不登记并记一条错误日志。返回撤回，只撤这一次登记
   */
  addNotice(notice: Notice, instance: string): () => void;
}

/**
 * 通过 declaration merging 向插件定义注入展示元数据：extends 与 subsystem。写这两个字段的包要引入本包才看得到声明，
 * 只为类型引入时写 `import type {} from '@aalis/api-webui'`、把本包列进 devDependencies 即可。
 * 页面与提示不是静态字段：在 apply 里经 webuiServer 的 definePage 与 notify 登记。
 */
declare module '@aalis/core' {
  interface PluginMeta {
    /** 声明该插件对 core 的扩展（新增事件、钩子），仅用于前端展示。 */
    extends?: ExtendDeclaration;
    /**
     * 插件列表里归到哪一组：组名与排序见 {@link DEFAULT_SUBSYSTEM_METADATA}，表里没有的 id 原样当组名、排在表里的之后，
     * 没写的排在最后。
     */
    subsystem?: string;
  }
}

/**
 * 插件可以声明它对 core 做了哪些扩展，用于前端展示和文档生成。
 *
 * 仅是元数据描述，core 不会读取也不会校验，仅透传给 WebUI 展示。写在 definePlugin 的 `extends` 字段里：
 *
 * @example
 * definePlugin({
 *   name: '@acme/plugin-example',
 *   extends: { events: ['example:tick', 'example:error'], hooks: ['example:before'] },
 *   …
 * });
 */
export interface ExtendDeclaration {
  /** 该插件新增的自定义事件名 */
  events?: string[];
  /** 该插件新增的自定义钩子名 */
  hooks?: string[];
}

// ----- 子系统展示目录 -----

/**
 * 子系统展示目录条目。
 *
 * **职责边界**：
 * - 这是 **WebUI 展示层契约**：插件列表（`GET /api/plugins`）给出每个插件声明的 `subsystem`，界面的插件区按它分组，
 *   组名与顺序取本表。
 * - `subsystem` 这个字段由本包挂到插件定义上（见上面的 PluginMeta），内核与 core 不认识它。
 * - 本表只描述 **展示元数据**（组名 / 排序），**不写死插件归属**。组名取自本包的字典，界面按读者语言渲染。
 *   归属由每个插件在 `definePlugin({ subsystem: 'llm' })` 中声明。
 *
 * 解耦收益：
 *   - 新增插件不需要改 api-webui（只改插件自身）
 *   - 新增子系统：只在本表加一行元数据即可（id 未匹配时回退为 id 直接展示）
 *   - api-webui 不再反向耦合具体插件 npm 名
 */
export interface SubsystemMetadata {
  /** subsystem id（与插件定义的 subsystem 字段对应） */
  id: string;
  /** 组名 */
  label: TextRef;
  /** 排序权重，越小越靠前 */
  order: number;
}

/**
 * 默认子系统元数据。
 *
 * 仅提供常用 id 的组名与排序；插件可任意自定义 subsystem id，未命中本表的按 id 原样显示、排在表里的之后，
 * 没声明的排在最后。
 */
export const DEFAULT_SUBSYSTEM_METADATA: readonly SubsystemMetadata[] = Object.freeze([
  { id: 'system', label: t('subsystemSystem'), order: 0 },
  { id: 'core', label: t('subsystemCore'), order: 10 },
  { id: 'platform', label: t('subsystemPlatform'), order: 20 },
  { id: 'agent', label: t('subsystemAgent'), order: 30 },
  { id: 'llm', label: t('subsystemLlm'), order: 40 },
  { id: 'embedding', label: t('subsystemEmbedding'), order: 50 },
  { id: 'memory', label: t('subsystemMemory'), order: 60 },
  { id: 'persona', label: t('subsystemPersona'), order: 70 },
  { id: 'tools', label: t('subsystemTools'), order: 80 },
  { id: 'storage', label: t('subsystemStorage'), order: 85 },
  { id: 'message', label: t('subsystemMessage'), order: 90 },
  { id: 'media', label: t('subsystemMedia'), order: 95 },
  { id: 'session', label: t('subsystemSession'), order: 100 },
  { id: 'skills', label: t('subsystemSkills'), order: 110 },
  { id: 'scheduler', label: t('subsystemScheduler'), order: 120 },
  { id: 'authority', label: t('subsystemAuthority'), order: 130 },
  { id: 'user', label: t('subsystemUser'), order: 140 },
  { id: 'external', label: t('subsystemExternal'), order: 160 },
]);

/**
 * 前端提供者（忒修斯之船「换前端」契约）：把一份已构建的前端静态目录交给
 * webui-server 托管。第三方前端两条接入：
 * - **纯静态包**：package.json 标 `aalis.client: true` + 含 `dist/index.html`，被
 *   webui-server 自动发现挂载（无需 `apply`，runtime 不会把它当插件加载）。
 * - **主动覆盖**：插件 `apply` 里 `provide(webuiClient, impl, { label })`，优先于自动发现；
 *   多前端切换时显示的名字优先取提供方插件的 `displayName`，没有时取 provide 的 `label` 选项。
 *
 * 前端自带字典（schema-i18n 的 defineTexts，外壳的与随它打包的库的）时，构建时把这些字典的目录条目写进静态目录下的
 * {@link CLIENT_TEXTS_FILE}，webui-server 挂载它时登记进服务进程的目录：「翻译」页列得出它们的齐全度，语言包作者拿得到
 * 原文指纹。没有这个文件的前端照常挂载
 */
export interface WebuiClientProvider {
  /** 返回含 index.html 的前端静态目录绝对路径 */
  getClientDir(): string;
}

/** 前端静态目录下随前端打包的字典：schema-i18n 的目录条目（CatalogEntry）组成的 JSON 数组 */
export const CLIENT_TEXTS_FILE = 'aalis-texts.json';

// ----- 服务描述符（调用型：业务层就是提供者的形状）-----
export const webuiClient = defineService<WebuiClientProvider>('webui-client');

// ===== 服务描述符（按激活绑定）=====

/** `webui-server` 的业务层：调用转发给选中的那一家，页面与提示的登记归属这次激活，提供者换人自动重挂，停用时同一拍撤回 */
export interface BoundWebui extends WebUIService {
  /**
   * 登记一个页面：声明式页面的组件、数据源、动作与处理函数一次给出，返回形状按组件种类推出，引用了没声明的动作在编译期
   * 报错；插件前端页面给出框架所在的模块、数据源与动作，输入按声明推出。要在引用它的 notify 之前登记
   */
  definePage<
    const P extends PagePlacement = 'plugin',
    const S extends Record<string, unknown> = Record<never, never>,
    const R extends Record<string, unknown> = Record<never, never>,
  >(page: PageDefinition<P, S, NoInfer<keyof S & string>, R>): PageHandle;
  /** 发一条提示；同一个 id 再发一次就是替换 */
  notify(notice: Notice): NoticeHandle;
}

export const webuiServer = defineService<WebUIService, BoundWebui>('webui-server', port => {
  // 先建页面的归属表：提供者换人时按创建次序重挂，提示的 open 要在它指向的页面挂上之后才核得过
  const pages = port.registrar<PageDefinition>({
    key: page => page.key,
    register: (service, page) => service.addPage(page, port.id),
  });
  const notices = port.registrar<Notice>({
    key: notice => notice.id,
    register: (service, notice) => service.addNotice(notice, port.id),
  });
  const facade: Pick<BoundWebui, 'definePage' | 'notify'> = {
    definePage(page) {
      pages.add(page as PageDefinition);
      return {
        invalidate: (componentId, sessionId) => {
          if (port.present) port.provider.invalidate(port.id, page.key, componentId, sessionId);
        },
      };
    },
    notify: notice => ({ clear: notices.add(notice) }),
  };
  return Object.assign(Object.create(port.provider) as BoundWebui, facade);
});

// ----- 需要处理 -----

/** 配置里的一处问题：path、kind、code 同 schema-config 的 SchemaIssue，message 是这一处的说明 */
export type ConfigIssueView = Pick<SchemaIssue, 'path' | 'kind' | 'code'> & { message: string | TextRef };

/**
 * 插件实例未启动的原因与配置里的问题，插件列表与「需要处理」共用这一份，由服务端算好，界面照字段画：
 * - `lacking`：pending 时缺的 required 服务。每条从直接提供者沿依赖链追到根（api-doctor 的共享判据）：根失败（带它的
 *   失败说明）、停用、在运行却没在提供、没有已装的插件提供、互相等待成环。一个服务有几个已装的提供者、没有一个只是在等时，
 *   各提供者追到的根都列出来；
 * - `waiting`：pending 时在等的服务，根插件在启动，它发布了就有。只在等的插件不算故障；
 * - `unconfigured`：error 时必填却没填的配置项路径（schema-config 的 validateConfig 报的 missing：`''` 算没填，
 *   密钥引用 `{ $secret }` 算填了）；
 * - `invalid`：没停用时配置里不合法的值（validateConfig 报的 invalid，密钥引用算合法）。判的是配置文档里这个实例的那一段，
 *   宿主不提供配置文档时是运行态配置。
 *
 * `lacking`、`waiting` 只在 pending 时有，`unconfigured` 只在 error 时有，`invalid` 停用时为空。链的根插件待配置与否，看它
 * 自己那一行的 `unconfigured`。
 */
export interface PluginBlockers {
  lacking: UnmetService[];
  waiting: UnmetService[];
  unconfigured: string[];
  invalid: ConfigIssueView[];
}

/**
 * 「需要处理」的一项，每项计 1：
 * - `plugin`：插件实例的故障：失败（`error`，带原因，即 api-doctor 的 failureText），缺服务（`pending` 且 `lacking` 不空），
 *   或配置里有不合法的值（`invalid` 不空，插件可以照常在运行）。一个插件只算一项，几样都有时都写在这一项里。只在等别的插件
 *   启动的不在这里；
 * - `notice`：插件的提示，`instance` 是发出它的插件实例。
 */
export type AttentionItem =
  | ({ kind: 'plugin'; instance: string; state: PluginState; error?: string | TextRef } & PluginBlockers)
  | ({ kind: 'notice'; instance: string } & Notice);

// ----- 管理面推送 -----
//
// 会话之外的推送走 WebUI 的 WebSocket 端点 `/admin`，与会话协议的 `/session` 分开，认证相同（cookie 里的登录口令）。
// 每个文本帧是一个 JSON 对象，`type` 区分种类。服务端不校验自己发出的帧，前端照它实现。

/**
 * 日志的筛选，历史（`GET /api/logs/tail`、`/api/logs/range` 的同名查询参数）与实时推送（`log.subscribe`）共用同一判定，客户端也据此过滤切换订阅时迟到的推送：
 * - `level`：这一级及以上；
 * - `plugin`：插件实例 id，认这个实例与它分出的子作用域的日志；
 * - `text`：日志正文里含有这段文字，不分大小写。
 *
 * 几项一起给时都要满足，空字符串当没给
 */
export interface LogFilter {
  level?: LogLevel;
  plugin?: string;
  text?: string;
}

export const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

/**
 * 客户端传入实例名列表，服务端按名查询当前登记表。作用域去掉根名后，取按冒号分段的最长已登记实例名。
 * 筛选指定的实例本身始终算在内，卸载后仍可查询它的历史日志。
 */
export function logMatcher(instances: readonly string[] | ((name: string) => boolean)) {
  const registered = typeof instances === 'function' ? instances : (name: string) => instances.includes(name);
  return ({ level, plugin, text }: LogFilter) => {
    const floor = LOG_LEVELS.indexOf(level ?? 'debug');
    const needle = text?.toLowerCase();
    return (entry: LogEntry): boolean => {
      if (LOG_LEVELS.indexOf(entry.level) < floor) return false;
      if (needle && !entry.message.toLowerCase().includes(needle)) return false;
      if (!plugin) return true;
      const segments = entry.scope.split(':').slice(1);
      for (let n = segments.length; n > 0; n--) {
        const instance = segments.slice(0, n).join(':');
        if (instance === plugin) return true;
        if (registered(instance)) return false;
      }
      return false;
    };
  };
}

/**
 * 前端发往 `/admin` 的消息：日志页打开时订阅实时日志（带 `filter` 时只推符合的，再订阅一次换掉筛选），离开时退订。
 * 认不出的消息（含写法不对的筛选）服务端忽略，连接与之前的订阅照常
 */
export type WebuiAdminClientMessage = { type: 'log.subscribe'; filter?: LogFilter } | { type: 'log.unsubscribe' };

/**
 * `/admin` 推给前端的事件：
 * - `log`：一条新日志，只推给订阅了、符合它订阅时的筛选的连接。先订阅、再带同一份筛选取 `GET /api/logs/tail`，两边按 `seq` 去重；
 * - `plugins.changed`：插件状态可能变了，或页面登记表变了，前端重取插件与页面（`GET /api/plugins`、`GET /api/pages`）。
 *   一次启停可能接连变几次，服务端合并短时间内的几次再推；
 * - `page.invalidate`：插件说这一页的数据变了。带 componentId 时只重取这个组件；带 sessionId 时只有打开着这个会话的面板重取。
 *   服务端按这四项合并短时间内的连发；
 * - `layout.changed`：owner 的布局记录（固定的页面、会话面板的标签）变了，前端重取 `GET /api/layout`；
 * - `attention.changed`：「需要处理」变了（插件的故障有变、提示登记或撤回），前端重取 `GET /api/attention`；
 * - `server.closing`：提供管理面的插件正在关闭（应用停机、重启，或它单独停用、重启），连接随后断开；重连上以后前端整页重新加载；
 * - `client.reload`：前端偏好改了、有前端包被卸载，或提供前端的插件上线、下线，活跃前端可能换了，前端整页重新加载。
 */
export type WebuiAdminEvent =
  | { type: 'log'; entry: LogEntry }
  | { type: 'plugins.changed' }
  | { type: 'page.invalidate'; instance: string; pageKey: string; componentId?: string; sessionId?: string }
  | { type: 'layout.changed' }
  | { type: 'attention.changed' }
  | { type: 'server.closing' }
  | { type: 'client.reload' };

// ----- 页面与提示，见 page.ts；插件前端的消息通道，见 frame.ts；主题的令牌表、文件格式与内置主题，见 theme.ts；
// 管理面 REST 的路由表与请求、回应的类型，见 rest.ts -----

export * from './frame.js';
export * from './page.js';
export * from './rest.js';
export * from './theme.js';
