// ============================================================
// app.ts — App：内核加上各实例的配置
//
// 内核不认识配置。App 包着一个内核，记着每个实例已生效的那一份配置，并以宿主根的身份提供 `config` 服务；
// 它的插件管理面就是内核的那一个，只在登记、重载、读条目三处多带配置。
// ============================================================

import {
  type BoundOf,
  defineService,
  Kernel,
  type KernelOptions,
  type Logger,
  type PluginDefinition,
  type PluginEntry,
  type PluginManagerService,
  provide,
  type Uses,
} from '@aalis/kernel';
import { cloneConfigObject, ownConfigObject } from '@aalis/schema-config';

type Config = Record<string, unknown>;

/**
 * 本次激活的配置：装配时向提供者按本实例的 id 取一份拷贝，这次激活期间不变，改它只影响本次激活。
 * 提供者按实例 id 交出那个实例已生效的配置，每次调用一份新的拷贝：没登记过的 id 是空对象，卸载走了的到 App 清掉它
 * 为止仍是它最后的那一份。
 */
export const config = defineService<(instanceId: string) => Config, Readonly<Config>>('config', port =>
  port.provider(port.id),
);

/** App 构造选项：同内核的（见 KernelOptions） */
export type AppOptions = KernelOptions;

/** App 的插件管理面：内核的管理面（见 PluginManagerService），登记、重载、读条目三处多带配置 */
interface AppPlugins extends Omit<PluginManagerService, 'register' | 'reload' | 'getPlugin'> {
  /**
   * 同内核的 register，多收 config：实例配置（纯对象，不传即 {}），拷成 App 自己的一份、原样生效，不合并默认值，也不读配置
   * 文档（那是宿主的事）；名叫 `__proto__` / `constructor` / `prototype` 的键不收。不是纯对象或拷不了（环状引用、读取抛错）
   * 的记 error、返回 false。内核受理了才记下。
   */
  register(
    definition: PluginDefinition,
    config?: Config,
    instanceId?: string,
    options?: { disabled?: boolean },
  ): false | Promise<true>;
  /**
   * 同内核的 reload，`change.config` 给了就换上新的配置：与登记时同样的校验与拷贝，不过就什么都不动（warn，返回 false）；
   * 内核受理了才换。在跑的这一次带着它起来时的配置关，新的一次读到新的；停用着的只换不起。
   */
  reload(instanceId: string, change?: { config?: Config; definition?: PluginDefinition }): false | Promise<true>;
  /** 同内核的 getPlugin，多一项 `config`：已生效配置的一份拷贝，写它进不了 App 记着的那一份 */
  getPlugin(instanceId: string): (PluginEntry & { config: Config }) | undefined;
}

/**
 * 应用：内核（见 Kernel）加上各实例的配置。插件发现、配置文档与 Node 专有的实现由宿主（@aalis/runtime）提供。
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
    const kernel = new Kernel(options);
    this.#kernel = kernel;
    this.logger = kernel.logger;
    const manage = kernel.plugins;
    // 与内核的插件管理器同一个作用域：配置被拒的日志与它记的登记、重载日志排在一处
    const log = this.logger.child('plugins');

    // 各实例已生效的配置：实例 id → App 自己的一份拷贝。只在下面三处写：登记受理、换配置受理、清掉离开注册表的。
    const configs = new Map<string, Config>();
    const effective = (instanceId: string): Config => cloneConfigObject(configs.get(instanceId) ?? {});
    kernel.bind({ provide }).provide.use(config, effective, { exclusive: true });

    // 实例离开注册表（卸载做完）之后清掉它的配置。内核的状态通知不带是谁变了，要知道谁走了得拿整张表对一遍注册表；
    // 每次通知都对，一个管理动作的花费就随在册的实例数涨。所以攒够与表里条数一样多次通知才对一遍：摊到每次通知是一条，
    // 走了的最多多留这么多次通知。对的时候按那一刻的注册表判：同一个 id 又登记了的，登记时已写上新的一份，这里看到
    // 它在册，不动。停机开始之后内核不再通知，那时 App 也不再受理登记
    let noticed = 0;
    manage.watch(() => {
      if (++noticed < configs.size) return;
      noticed = 0;
      for (const instanceId of configs.keys()) if (!manage.getPlugin(instanceId)) configs.delete(instanceId);
    });

    // 写表都排在内核受理之后、同一个同步段里：内核受理登记或重载之后，新的一次激活最早在下一个微任务才装配（内核的
    // 评估排在微任务里），那时来取的已是这里写下的一份。被拒的不写：表里只有内核收下的
    this.plugins = {
      ...manage,
      register: (definition, given, instanceId, options) => {
        const id = instanceId ?? definition.name;
        let own: Config;
        try {
          own = given === undefined ? {} : ownConfigObject(given);
        } catch (err) {
          log.error(`插件 "${id}" 的配置无效，拒绝注册:`, err);
          return false;
        }
        const accepted = manage.register(definition, id, options);
        if (accepted !== false) configs.set(id, own);
        return accepted;
      },
      reload: (instanceId, change) => {
        let next: Config | undefined;
        try {
          const given = change?.config;
          if (given !== undefined) next = ownConfigObject(given);
        } catch (err) {
          log.warn(`reload: 插件 "${instanceId}" 的新配置无效，不重载:`, err);
          return false;
        }
        const accepted = manage.reload(instanceId, change);
        if (accepted !== false && next) configs.set(instanceId, next);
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
