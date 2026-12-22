// ============================================================
// app.ts — App：内核加上各实例的配置与日志器
//
// 内核不认识配置，也不认识日志器。App 包着一个内核：记着每个实例已生效的那一份配置，把内核往外报的交给宿主注入的
// 日志器，并以宿主根的身份提供 `config`、`logger` 两个服务；它的插件管理面就是内核的那一个，只在登记、重载、读条目三处
// 多带配置。
// ============================================================

import {
  type BoundOf,
  defineService,
  Kernel,
  type PluginDefinition,
  type PluginEntry,
  type PluginManagerService,
  provide,
  type Uses,
} from '@aalis/kernel';
import { type ConfigSchema, cloneConfigValue, ownConfigObject } from '@aalis/schema-config';
import type { TextRef } from '@aalis/schema-i18n';
import type { Logger } from '@aalis/schema-log';
import './kernel-failures.js';
import { signalLine } from './kernel-signals.js';

type Config = Record<string, unknown>;

/**
 * 本次激活的配置：装配时向提供者按本实例的 id 取一份拷贝，这次激活期间不变，改它只影响本次激活（说的是 `use`；经 `list()`
 * 的条目读的，在第一次读那个条目的 `use` 时才取，取到的是那一刻生效的一份）。
 * 提供者按实例 id 交出那个实例已生效的配置，每次调用一份新的拷贝：没登记过的 id 是空对象，卸载走了的到 App 清掉它
 * 为止仍是它最后的那一份。
 */
export const config = defineService<(instanceId: string) => Config, Readonly<Config>>('config', port =>
  port.provider(port.id),
);

/**
 * 本次激活的日志器：装配时向提供者按本激活的登记位次取一次。插件激活拿到的是注入的日志器按它的实例 id 派生的子日志器，
 * 宿主根拿到的就是注入的那一个。提供者按作用域交出日志器：空串是注入的那一个，其余的每次调用派生一个。
 */
export const logger = defineService<(scope: string) => Logger, Logger>('logger', port => port.provider(port.seat));

declare module '@aalis/kernel' {
  interface PluginMeta {
    /** 给人看的名字（字符串或文字对象）。内核与 App 都不读它，展示方从登记上的定义读（`getPlugin` 的 `definition`） */
    displayName?: string | TextRef;
    /** 配置表单 Schema：插件配置的唯一声明来源（默认值经 defaultsFrom 派生）。 */
    configSchema?: ConfigSchema;
    /**
     * 允许同一份定义按配置文档里的多个段（`name:suffix`，见 `@aalis/schema-config` 的 `parseInstanceId`）登记多个实例，
     * 每个实例有独立的激活、配置与 id。默认 false：只按主实例那一段登记一次。内核不读它，按它放行的是本包的插件发现与
     * 配置同步。适合多实例的有 LLM / embedding / 平台适配器、存储后端等。
     */
    reusable?: boolean;
  }
}

/** App 构造选项 */
export interface AppOptions {
  /**
   * 日志器：`app.logger` 就是这个对象，须满足 Logger 写明的要求。内核往外报的（它吞掉的错误、插件管理的经过）按说的是谁
   * 交给它：宿主根的与不针对某一个实例的交给它自己，说某个实例的交给它按那个实例 id 派生的子日志器；App 拒收某个实例的
   * 配置时记的那一条也在那个实例名下。什么时候交、哪些推迟一个微任务，见内核的 KernelOptions.report。
   */
  logger: Logger;
}

/** App 的插件管理面：内核的管理面（见 PluginManagerService），登记、重载、读条目三处多带配置 */
interface AppPlugins extends Omit<PluginManagerService, 'register' | 'reload' | 'getPlugin'> {
  /**
   * 同内核的 register，多收 config：实例配置（纯对象，不传即 {}；里面只收纯数据：null、布尔、字符串、有限数、纯对象与
   * 普通数组），拷成 App 自己的一份、原样生效，不合并默认值，也不读配置文档（那是宿主的事）；名叫 `__proto__` /
   * `constructor` / `prototype` 的键不收，值是 undefined 的键当作没写。不是纯对象、里面有纯数据之外的值、嵌套超过 64 层
   * （配置本身是第 1 层）或拷不了（环状引用、读取抛错）的记 error、返回 false。内核受理了才记下。
   */
  register(
    definition: PluginDefinition,
    config?: Config,
    instanceId?: string,
    options?: { disabled?: boolean },
  ): false | Promise<true>;
  /**
   * 同内核的 reload，`change.config` 给了就换上新的配置：与登记时同样的校验与拷贝，不过就什么都不动（warn，返回 false）；
   * 内核没受理的不换。受理的那一刻换上：叫停的那一次的取消监听里读这个实例，定义与配置都已是新的。在跑的这一次带着它
   * 起来时的配置关，新的一次读到新的；停用着的只换不起。
   */
  reload(instanceId: string, change?: { config?: Config; definition?: PluginDefinition }): false | Promise<true>;
  /** 同内核的 getPlugin，多一项 `config`：已生效配置的一份拷贝，写它进不了 App 记着的那一份 */
  getPlugin(instanceId: string): (PluginEntry & { config: Config }) | undefined;
}

/**
 * 应用：内核（见 Kernel）加上各实例的配置与日志器。插件发现与配置文档是本包另外的宿主件，由宿主接上；Node 专有的实现在 @aalis/runtime。
 *
 * @example
 * const app = new App({ logger });
 * await Promise.all([app.plugins.register(memoryPlugin, { maxItems: 100 }), app.plugins.register(agentPlugin)]);
 */
export class App {
  readonly #kernel: Kernel;
  readonly plugins: AppPlugins;
  readonly logger: Logger;

  constructor(options: AppOptions) {
    const root = options.logger;
    this.logger = root;
    // 作用域 → 日志器：与内核往外报时说的是谁（instance）、服务登记的位次是同一套名字。宿主根（空串）用注入的那一个；实例名下的每次
    // 现要（子日志器不带状态，Logger 的要求），不另存一张要清的表
    const scoped = (scope: string): Logger => (scope === '' ? root : root.child(scope));
    const kernel = new Kernel({
      report(signal) {
        const [level, message, ...args] = signalLine(signal);
        scoped(signal.instance)[level](message, ...args);
      },
    });
    this.#kernel = kernel;
    const manage = kernel.plugins;

    // 各实例已生效的配置：实例 id → App 自己的一份拷贝。写表只有登记、换配置两处，内核收下之后各收一次表（见 trim）。
    const configs = new Map<string, Config>();
    const effective = (instanceId: string): Config => cloneConfigValue(configs.get(instanceId) ?? {}) as Config;
    const publish = kernel.bind({ provide }).provide.use;
    publish(logger, scoped, { exclusive: true });
    publish(config, effective, { exclusive: true });

    // 卸掉的实例不当场清：经交给插件的管理面卸载的，App 看不到。表只在写进一个新 id 时变大，内核收下那一次写之后在这里收：
    // 条数超过上次清完时的两倍，拿整张表对一遍注册表、删掉不在册的。记着的条数因此不超过上次清完时的两倍，对一遍的花费摊到
    // 每次写是常数次查询，与在册的实例数无关。对的时候按那一刻的注册表判，刚写的这一条也一样：同一个 id 又登记了的在册，不动
    let limit = 0;
    const trim = (): void => {
      if (configs.size <= limit) return;
      for (const id of configs.keys()) if (!manage.getPlugin(id)) configs.delete(id);
      limit = 2 * configs.size;
    };

    // 返回给调用方时表里只有内核收下的：内核不在发起方的栈上起激活（契约规则 15），新的一次激活装配时来取的已是这里
    // 写下的一份。登记在内核受理之后写。换配置在交给内核之前写、被拒就还原：内核受理重载时当场叫停在跑的那一次，
    // 它的取消监听就在这个调用栈里跑，那时这个实例的定义已经换上，配置也要是新的一份；监听里又受理了一次换配置的，
    // 那一次写在后，留下的就是它。还原只在表里还是预写的这一份时做：内核读新定义的字段时重入、受理了的另一次写（换配置，
    // 或卸掉后用同一个 id 再登记）不是这一次的，这一次被拒不动它。没有重入时表里就是预写的这一份（刚拷出来的对象，别处拿不到），
    // 与无条件还原同一个结果
    this.plugins = {
      ...manage,
      register: (definition, given, instanceId, options) => {
        const id = instanceId ?? definition.name;
        let own: Config;
        try {
          own = given === undefined ? {} : ownConfigObject(given);
        } catch (err) {
          scoped(id).error(`插件 "${id}" 的配置无效，拒绝注册:`, err);
          return false;
        }
        const accepted = manage.register(definition, id, options);
        if (accepted !== false) {
          configs.set(id, own);
          trim();
        }
        return accepted;
      },
      reload: (instanceId, change) => {
        let next: Config | undefined;
        try {
          const given = change?.config;
          if (given !== undefined) next = ownConfigObject(given);
        } catch (err) {
          scoped(instanceId).warn(`reload: 插件 "${instanceId}" 的新配置无效，不重载:`, err);
          return false;
        }
        if (!next) return manage.reload(instanceId, change);
        const before = configs.get(instanceId);
        configs.set(instanceId, next);
        const accepted = manage.reload(instanceId, change);
        if (accepted !== false) trim();
        else if (configs.get(instanceId) === next) {
          if (before) configs.set(instanceId, before);
          else configs.delete(instanceId);
        }
        return accepted;
      },
      getPlugin: instanceId => {
        const entry = manage.getPlugin(instanceId);
        return entry && { ...entry, config: effective(instanceId) };
      },
    };
  }

  /** 宿主取根激活绑定的服务接口（见 Kernel.bind） */
  bind<U extends Uses>(uses: U): BoundOf<U> {
    return this.#kernel.bind(uses);
  }

  /** 停止应用（见 Kernel.stop） */
  stop(): Promise<void> {
    return this.#kernel.stop();
  }

  /** 是否已开始停机（见 Kernel.stopping） */
  get stopping(): boolean {
    return this.#kernel.stopping;
  }
}
