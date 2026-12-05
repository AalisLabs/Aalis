import type { PluginManagerService } from '../types/app.js';

import { ServiceContainer } from '../primitives/services.js';

import { DefaultLogger, type Logger, LogHub, type LogLevel } from '../infrastructure/logger.js';

import { provide } from '../composition/core-services.js';
import type { BoundOf, Uses } from '../composition/descriptors.js';
import type { PluginDefinition } from '../composition/plugin-definition.js';

import type { Activation } from './activation.js';
import { ActivationHost } from './activation-host.js';
import { pluginsService } from './host-services.js';
import { PluginManager } from './plugin.js';

// ----- 应用配置选项 -----

/**
 * App 构造选项
 *
 * core 不感知"文件系统 / 进程 / 终端"等任何 I/O 概念，也不持有配置文档：插件从哪里来、
 * 配置存在哪里、怎么重启都是宿主的事，core 只接收注册时交来的插件定义、配置与禁用标记。
 * 选项全部可省。
 */
export interface AppOptions {
  /** 默认 Logger 的级别；缺省 'info'。注入了 `logger` 时不用 */
  logLevel?: LogLevel;
  /**
   * 注入自定义 LogHub。多 App 沙盒 / 集成测试 / 嵌入多实例场景下
   * 可以传入 `new LogHub()`使每个 App 拥有独立的日志通道，不互相串台。
   * 缺省 = `LogHub.default`（进程级共享，runtime sink 默认订阅的也是它）。注入了 `logger` 时不用
   */
  logHub?: LogHub;
  /**
   * 注入自定义 Logger 实现。
   * 注入后 core 不再写 LogHub 管线——runtime 的 console/file/webui sink
   * 监听的是 LogHub，是否对接由注入方自理。缺省 = DefaultLogger（根 scope 是 `app`，写入 logHub）。要按 App 固定日志时间戳，
   * 注入 `new DefaultLogger('app', level, hub, now)`。
   * 注入的实现须满足 {@link Logger} 写明的要求；`app.logger` 就是注入的（或缺省的）这个对象。
   * 插件管理器（作用域 `plugins`）的日志推迟一个微任务交给它，彼此先后不变：日志回调里发起的管理动作或 `stop()` 看到的是改完之后的状态；插件自己的日志不推迟。
   */
  logger?: Logger;
}

/**
 * Aalis 应用主容器
 *
 * core 的"内核"——只持有内存中的抽象（services / plugins 与各实例的运行配置），
 * 不接触任何外部 I/O。宿主需要的环境能力经 `AppOptions` 注入。
 *
 * @example
 * // 浏览器/嵌入式：插件与各自的配置由宿主直接交给 core
 * const app = new App({});
 * await Promise.all([app.plugin(memoryPlugin, { maxItems: 100 }), app.plugin(agentPlugin)]);
 *
 * // Node 宿主由 @aalis/runtime 提供插件发现、配置文档与 fs/yaml/spawn 实现
 */
export class App {
  /** 激活装配。根激活（host.root）是宿主绑定（{@link bind}）与核心服务的归属，不对外：宿主经 bind 取能力 */
  readonly #host: ActivationHost;
  /** 插件管理面：只有契约列出的方法，经它登记的 watch 算在根激活名下。编排用的内部方法经 #plugins */
  readonly plugins: PluginManagerService;
  readonly #plugins: PluginManager;
  readonly logger: Logger;

  /** 停机做完时落定（根激活关完、记下「已停止」之后）：每次 stop() 交回的都是它 */
  readonly #stopped: Promise<void>;

  constructor(options: AppOptions) {
    this.logger =
      options.logger ?? new DefaultLogger('app', options.logLevel ?? 'info', options.logHub ?? LogHub.default);
    // 1. 根激活。原语注册表不外露，插件与宿主都经描述符取用
    this.#host = new ActivationHost(new ServiceContainer(), this.logger);
    this.#stopped = this.#host.root.closed.then(() => this.logger.info('已停止'));
    const caps = this.#host.bind(this.#host.root, { provide });

    // 2. 插件管理器
    this.#plugins = new PluginManager(this.#host, this.logger);

    // 3. 插件管理服务：与内置五项同一登记规则（根激活、独占），只交出契约列出的方法
    const plugins = this.#plugins;
    const managing: Omit<PluginManagerService, 'watch'> = {
      getStatus: plugins.getStatus.bind(plugins),
      getPlugin: plugins.getPlugin.bind(plugins),
      reload: plugins.reload.bind(plugins),
      enable: plugins.enable.bind(plugins),
      disable: plugins.disable.bind(plugins),
      unload: plugins.unload.bind(plugins),
      register: plugins.register.bind(plugins),
    };
    const managingFor = (by: Activation): PluginManagerService => ({
      ...managing,
      watch: fn => plugins.watch(fn, by),
    });
    this.plugins = managingFor(this.#host.root);
    caps.provide.use(pluginsService, identity => managingFor(this.#host.caller(identity, pluginsService.name)), {
      exclusive: true,
    });
  }

  /**
   * 宿主取根激活绑定的服务接口：与插件同一套描述符与装配，登记归属根激活、随 App 停止撤回。
   * 插件拿的是自己激活的绑定，不复用这里的。
   */
  bind<U extends Uses>(uses: U): BoundOf<U> {
    return this.#host.bind(this.#host.root, uses);
  }

  /**
   * 注册插件
   *
   * 登记当场生效；随后的那次评估里它的 required 服务都有没在关的提供者的，起一次激活，返回的 Promise 等这次激活落定（成功；
   * 失败、已开始回滚，不等回滚关完；或 apply 还没返回就被拿下）才兑现，不等别的插件。那次评估里条件没成立的留在 pending、
   * 不等，之后条件成立时自己起。连着登记多个时它们各自起、同时初始化。apply 不返回的激活没有时限：返回的 Promise 一直
   * 不兑现，直到它被拿下。
   *
   * @param definition 插件定义（definePlugin 的产物）
   * @param config     实例配置（纯对象，不传即 {}），原样生效：core 不合并默认值，也不读配置文档（那是宿主的事）
   * @param instanceId 实例 ID（多实例时为 `name:suffix`，留空则使用 definition.name）
   * @param options.disabled 以禁用态登记（宿主按配置文档的禁用名单传入）
   * @returns 同 `plugins.register`：被拒（重名、未声明 reusable 的多实例、多实例 id 不是 name:后缀、校验失败等）时当场返回
   *   false，拒因已记一笔；受理了返回上面那个 Promise，兑现为 true
   */
  plugin(
    definition: PluginDefinition,
    config?: Record<string, unknown>,
    instanceId?: string,
    options?: { disabled?: boolean },
  ): false | Promise<true> {
    return this.#plugins.register(definition, config, instanceId, options);
  }

  /**
   * 停止应用。只停一次：每次调用（含清理期间的重入）都返回完整停机的同一 Promise。
   *
   * 同一个同步段里把停机那一刻在跑的插件与根激活一起定下要关，从此是停机态（管理动作一律拒绝、不再起新的激活）；
   * 之前已被管理动作、依赖丢失或初始化失败拿下、还没关完的，停机等它们关完。
   *
   * 清理回调不得 await 或返回该 Promise，否则会等待自身。仍在初始化的插件在同一个同步段里 abort。
   */
  stop(): Promise<void> {
    // 只停一次：停机的同步段里，根激活先于外来代码（abort 监听器、宿主日志器）被定下要关，那里重入读到已在停机，拿到的是
    // 同一个完成对象。同步发起：不能延后一轮微任务，否则管理动作可能抢在进入停机态之前通过前置检查。
    // 先定下、再记日志：日志器是宿主的代码，它在回调里发起的管理动作此时已一律被拒
    if (!this.stopping) {
      this.#plugins.stop();
      this.logger.info('正在停止...');
    }
    return this.#stopped;
  }

  /** 应用是否已开始停机（根激活已被定下要关）：运行中为 false，`stop()` 一开始即 true，停完之后不变 */
  get stopping(): boolean {
    return this.#host.root.resources.disposed;
  }
}
