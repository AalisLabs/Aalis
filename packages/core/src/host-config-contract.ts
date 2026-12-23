/**
 * host-config-contract.ts — 宿主配置文档契约
 *
 * 配置文档记的是「下次启动用什么」：插件配置、停用名单、服务偏好与各域业务字段（owners 等）。
 * 运行态里实例配置在 App，停用态与服务偏好在它包着的内核；文档的读写在本包的宿主件（host-config.ts），落盘交给宿主给的
 * provider。本包的 createHost 把文档作为 host-config 服务独占登记在根上；不经 createHost 装配的宿主要给插件读写文档，
 * 自己 provide 本描述符。管理类插件在 uses 里声明它；没有宿主提供时，声明 optional 的插件要自行降级。
 */

import { defineService, type PreferenceScope } from '@aalis/kernel';
import { type Localized, type TextRef, textOf } from '@aalis/schema-i18n';
import { t } from './texts.js';

/**
 * 宿主配置文档。本包只声明宿主层字段；各域业务字段经 declaration merging 注入：
 *
 * ```ts
 * declare module '@aalis/core' {
 *   interface ConfigDocument {
 *     owners?: Array<{ platform: string; userId: string }>;
 *   }
 * }
 * ```
 *
 * `[key: string]: unknown` 兜底：没做 declaration merging 的插件也能读到自己的顶层字段（类型为 unknown）。
 */
export interface ConfigDocument {
  logLevel: string;
  plugins: Record<string, Record<string, unknown>>;
  /** 被停用的插件实例 id；宿主登记插件时据此以停用态登记 */
  disabledPlugins?: string[];
  /** 服务偏好：serviceName → preferred contextId；宿主启动时与配置热重载时应用到服务容器 */
  servicePreferences?: Record<string, string>;
  /** 本插件偏好：插件实例 id → (serviceName → preferred contextId)，只对那个插件生效；应用时机同 servicePreferences */
  pluginServicePreferences?: Record<string, Record<string, string>>;
  [key: string]: unknown;
}

/**
 * 插件写进配置文档顶层的一个键的说明（插件配置在 `plugins` 里，由 configSchema 说明，不用它）。文字可以是字符串或
 * 文字对象（@aalis/schema-i18n），宿主按读者语言渲染
 */
export interface HostConfigKeyNote {
  label: string | TextRef;
  description?: string | TextRef;
  /** 值是映射时，各子键的说明 */
  fields?: Record<string, HostConfigKeyNote>;
}

declare module '@aalis/kernel' {
  interface PluginMeta {
    /** 本插件写进配置文档顶层的键的说明，键名到说明。宿主拿它向人说明这些键，例如写配置文件时写在键的上方 */
    hostConfigKeys?: Record<string, HostConfigKeyNote>;
  }
}

/**
 * 插件可见的配置文档读写面。
 *
 * 文档与运行态是两种形态：schema 里 `secret: true` 的字段在文档里是引用 `{ $secret: '<键>' }`，值在宿主的
 * 密钥存储里，宿主交给插件（运行态、`caps.config`）之前解析成原值。本接口读写的都是文档形态。
 *
 * 改插件配置用 {@link HostConfig.applyPluginConfig}：它一步完成运行态、文档、密钥与落盘。
 * 其余写方法只改文档，不改运行态；管理动作（plugins.enable / disable、services.prefer）也只改运行态，
 * 不写文档。要跨重启保留启停与偏好，调用方两边都写：先做管理动作，受理了就写文档、再 save()，不等它做完（启停看返回的
 * 不是 false）。
 * 按实例 id 取放的方法遇到 `__proto__` / `constructor` / `prototype` 这类 id 抛「插件 id 不合法」。
 * 按会话读带标记字段（configSchema 顶层写了 `session` 的字段）的插件声明 {@link ownHostConfig}，不声明本描述符。
 */
export interface HostConfig {
  /**
   * 文档在内存里确实被改了之后调用 fn，含义是「请重读」，不说明改了哪里：写方法改完、且改前改后确实不同时（写入相同的值
   * 不调；读法交出的是复制品，就地改了再写回照常调；setPluginEnabled 不调，启停由插件管理面的 watch 通知），applyPluginConfig
   * 受理且文档变了时（落盘失败也调，refused 不调），加载插件时补写了它的配置段之后（默认值、裁剪），配置热重载换下文档之后
   * （解析失败、文档没换不调）。不表示已落盘。
   * 登记时不调；改动之后的下一个微任务里调，期间的多次改动合并成一次；fn 抛错或返回被拒的 Promise 由宿主记一条 error，
   * 不影响别的订阅方。返回退订。要随本插件的激活撤回，经选择层的 follow 登记：`caps.hostConfig.follow(config => config.watch(fn))`
   */
  watch(fn: () => void | Promise<void>): () => void;
  /** 一个顶层字段（复制品：改它不影响文档，要改经 set 写回） */
  get<K extends keyof ConfigDocument>(key: K): ConfigDocument[K];
  /** 整份文档（复制品：改它不影响文档，要改经各写方法写回） */
  getAll(): Readonly<ConfigDocument>;
  /**
   * 写一个顶层字段，只改文档。`plugins` 不经这里整块替换（会绕过 setPluginConfig 的形态检查），宿主抛错；
   * 改插件配置用 {@link HostConfig.applyPluginConfig} 或 setPluginConfig。存的是 value 的复制品，写完再改它不影响文档。
   * 只收纯数据（null、布尔、字符串、有限数、纯对象与普通数组），文档里的嵌套从文档的根数起不超过 64 层（value 从第 2 层起），
   * 别的值与过深的值抛错、文档不动；对象里值是 undefined 的键当作没写，
   * value 本身是 undefined 即从文档里删掉这个键；名叫 __proto__ / constructor / prototype 的顶层键不写。
   * setPluginConfig 与 applyPluginConfig 收的配置须是纯对象，里面的值照同一规则收（配置段从第 3 层起）
   */
  set<K extends keyof ConfigDocument>(key: K, value: ConfigDocument[K]): void;
  /**
   * 实例在文档里的配置：密钥字段上是引用，不是原值（要原值读 `caps.config`）。返回复制品：改它不影响文档，
   * 要改经 {@link HostConfig.applyPluginConfig} 或 setPluginConfig 写回
   */
  getPluginConfig<T extends Record<string, unknown> = Record<string, unknown>>(instanceId: string): T;
  /**
   * 只写文档、不改运行态；改了当场生效的条目（configSchema 顶层写了 `session` 或 `live` 的）插件用时从文档现读，写进来当场就
   * 生效。只收文档形态：config 须为纯对象（null、数组、标量抛错）；宿主有密钥存储、且查得到实例的 schema 时，
   * 密钥字段上的非空明文（例如把 `caps.config` 原样写回）抛错，不让原值进文档。存的是 config 的复制品。改配置要连运行态一起
   * 生效用 {@link HostConfig.applyPluginConfig}
   */
  setPluginConfig(instanceId: string, config: Record<string, unknown>): void;
  /**
   * 改一个实例的配置并让它生效：按宿主的配置政策规范化（补 configSchema 派生的默认值；宿主裁剪时删掉 schema 外字段，
   * 与它加载插件时同步配置同一政策）、拆出密钥、写文档、更新运行态（未登记的后缀实例按同模块的定义登记）、落盘。
   *
   * `submitted` 是文档形态：
   * - 顶层值为 null 的键是清空：有默认值的回到默认值，没有的删掉，键在配置里的位置不变；
   * - 密钥字段上另可写新值：引用 `{ $secret: '<键>' }` 保持（或改指向那个键）；非空明文在顶层与分组里的字段写进该实例
   *   当前文档在同一位置引用的键（键被别处共用时一并改到它们；同一次提交里几个字段引用同一个键、填的值不同时，先一个
   *   写进这个键，其余各新建键），没有引用时新建键，数组元素里的字段一律新建键；
   *   `''`、空 map、空 list 不是密钥值，原样写进文档。
   *
   * 运行态不受理（停机中、等着卸载的后缀实例、要换配置或重试而实例正在卸载、新的后缀实例登记被拒、填进密钥的原值之后嵌套过深）时
   * 返回 `refused`，文档与密钥都与提交之前相同。重载与登记受理了就落盘并返回，不等它们做完：返回时实例可能还在关或还在初始化，结果看插件状态。
   * 受理后返回 `applied`：`reloaded` 为 false 表示解析出的配置与运行态相同，没有重启（当场生效的条目不进运行态，只改它们时
   * 不重启）；启动失败的（`failure` 有值）总是重启，正在启动的改了什么都重启。`changed` 是这个实例在文档里的那一段变没变；
   * `trimmed` 是裁掉的 schema 外字段的路径（分组里的写成 `组.键`），宿主另记一条告警；
   * `saveError` 是落盘失败（拒写用 {@link isConfigSaveRefused} 判定），此时改动已在运行态与文档里生效，只是没写进配置文件
   * （密钥先写，新填的值可能已经写进密钥存储）。
   * 文档先于运行态写下：重载叫停的那次激活在取消时读到的已是这一份，它又提交同一个实例的，以这一份为底，以后写的为准。
   * 参数不合法时抛错：id 不合法，submitted 不是纯对象（null、数组、标量），或实例没登记、也没有可用来新建它的同模块定义（模块须已登记且声明 reusable）。
   * 本次提交新引入的悬空引用（键既不在密钥存储里、也不是这次写入的，或在存储里但值是空的）同样抛错，运行态与文档都不动；提交前就悬空、原样带回的放行。
   */
  applyPluginConfig(instanceId: string, submitted: Record<string, unknown>): Promise<ApplyPluginConfigResult>;
  /**
   * 删掉实例的配置段，只改文档（写了 `live` 的条目当场就读到默认值）；它去掉了最后一处引用的密钥，落盘之后由宿主从密钥存储里
   * 一并删掉。删掉之前配置源的外部修改读了进来的留着，由 {@link HostConfig.unreferencedSecrets} 列出
   */
  removePluginConfig(instanceId: string): void;
  /** 密钥存储里没有被任何配置段引用的键，只有键名；宿主没有密钥存储时为空 */
  unreferencedSecrets(): string[];
  /**
   * 删掉密钥存储里一个没有被引用的键：落盘（{@link HostConfig.save}）之后由宿主从密钥存储里删掉，那时又被配置引用了的留着，
   * 删掉之前配置源的外部修改读了进来的也留着。
   * 键不在 {@link HostConfig.unreferencedSecrets} 里（不在密钥存储里，或还被引用）时抛错
   */
  removeSecret(key: string): void;
  /**
   * 配置里引用了密钥存储里没有的键（或键在、值是空的）的已登记实例，各带它悬空的引用：`path` 是字段在该实例配置里的位置，`key` 是引用的键。
   * 这样的引用宿主原样交给插件：经 `parseConfig` 读配置的插件激活失败，不经它的照常激活、拿到的是引用对象
   */
  danglingSecrets(): Array<{ instanceId: string; refs: Array<{ path: string; key: string }> }>;
  isPluginDisabled(instanceId: string): boolean;
  setPluginEnabled(instanceId: string, enabled: boolean): void;
  /** 服务偏好（服务名 → 偏好的 contextId，复制品）。给 `scope.for`（插件实例 id）是那个插件的本插件偏好，不给是全局偏好 */
  getServicePreferences(scope?: PreferenceScope): Record<string, string>;
  setServicePreference(name: string, contextId: string, scope?: PreferenceScope): void;
  removeServicePreference(name: string, scope?: PreferenceScope): void;
  /**
   * 持久化当前文档（连同宿主的密钥存储，先写密钥）。返回的 Promise 兑现时保存已完成（宿主不持久化时立即兑现、不写盘）；失败以拒绝传出，调用方应 await。
   * 配置源有尚未生效的外部修改而拒写时以 {@link ConfigSaveRefusedError} 拒绝（用 {@link isConfigSaveRefused} 判定），
   * 其它失败（如写入出错）原样传出。
   * 失败时提供方已记一笔日志（拒写记告警，其它记 error）并把拒绝标记为已处理：不 await 的调用不会变成未处理拒绝。
   * 几次保存按发起的先后一个接一个做，上一次落定（写成或失败）才开始下一次；不负责与外部编辑合并。
   */
  save(): Promise<void>;
}

/** {@link HostConfig.applyPluginConfig} 的结果 */
export type ApplyPluginConfigResult =
  | { status: 'refused' }
  | { status: 'applied'; reloaded: boolean; changed: boolean; trimmed: string[]; saveError?: unknown };

/**
 * 宿主因配置源有尚未生效的外部修改而拒绝保存：可预期的拒绝（盘上内容受保护），不是落盘故障。
 * 宿主抛它；调用方用 {@link isConfigSaveRefused} 与写入失败等其它拒绝区分，不用 instanceof。
 */
export class ConfigSaveRefusedError extends Error {
  override name = 'ConfigSaveRefusedError';
}

/**
 * 判定 `save()` 的拒绝是否为宿主拒写 —— 契约级判据，全体消费者复用，勿各自重抄。
 *
 * 只按 `name` 判定：进程里装有两份本包时，宿主抛出的是它解析到的那份类，换一份做 instanceof 就不成立，
 * 按 name 两份都认得。instanceof 认得出的实例 name 同样相符，所以不另留 instanceof 快路径。
 */
export function isConfigSaveRefused(err: unknown): boolean {
  return (err as { name?: unknown } | null | undefined)?.name === 'ConfigSaveRefusedError';
}

export const hostConfig = defineService<HostConfig>('host-config');

/**
 * 只读窄面：本实例在配置文档里的那一段，与文档变了的通知。与 {@link hostConfig} 同一个服务名、描述符对象不同，只供消费（写在插件的 uses 里），
 * 不能拿去 provide：那会在同一个服务名下造出第二家提供者。
 */
export interface OwnHostConfig {
  /** 本实例在配置文档里的那一段（复制品，文档形态）；没有这一段时为空对象 */
  get(): Record<string, unknown>;
  /** 配置文档变了时调用 fn，约定同 {@link HostConfig.watch}：整份文档里哪里变了都调，不只是本实例那一段 */
  watch(fn: () => void | Promise<void>): () => void;
}

/** 见 {@link OwnHostConfig}。返回新对象，不经原型链挂到完整的提供者上；复制品由 getPluginConfig 交出 */
export const ownHostConfig = defineService<HostConfig, OwnHostConfig>('host-config', port => ({
  get: () => port.provider.getPluginConfig(port.id),
  watch: fn => port.provider.watch(fn),
}));

/**
 * 落盘失败的那一句：拒写（{@link isConfigSaveRefused}）说已在运行态生效、未写入配置文件，并按 `reconcile` 说之后怎样与文件
 * 对齐（reload：修好文件后按文件内容重载；restart：重启时以文件内容为准）；其余失败说写入失败、改动保留在文档里
 */
export function saveFailureText(err: unknown, reconcile: 'reload' | 'restart'): TextRef {
  return isConfigSaveRefused(err)
    ? t('notWritten', { error: textOf(err), reconcile })
    : t('writeFailed', { error: textOf(err) });
}

/**
 * 宿主写进配置文件的说明（各键上方的注释）的渲染：宿主把整份说明交给 render，拿回文字对象都换成文字的同形值。
 * 由管语言的插件提供，按宿主读者的语言渲染；没有提供者时、render 抛错时宿主按原文写
 */
export interface HostConfigNotes {
  render<T>(value: T): Localized<T>;
}
export const hostConfigNotes = defineService<HostConfigNotes>('host-config-notes');
