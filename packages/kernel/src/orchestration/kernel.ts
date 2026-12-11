import type { PluginManagerService } from '../types/management.js';

import { ServiceContainer } from '../primitives/services.js';

import type { Logger } from '../infrastructure/logger.js';

import { provide } from '../composition/builtins.js';
import type { BoundOf, Uses } from '../composition/descriptors.js';

import type { Activation } from './activation.js';
import { ActivationHost } from './activation-host.js';
import { pluginsService } from './host-services.js';
import { PluginManager } from './plugin.js';

// ----- 构造选项 -----

/**
 * Kernel 构造选项
 *
 * 内核不感知"文件系统 / 进程 / 终端"等任何 I/O 概念，也不持有配置文档：插件从哪里来、
 * 配置存在哪里、怎么重启、日志写到哪里都是宿主的事，内核只接收注册时交来的插件定义、配置与禁用标记。
 */
export interface KernelOptions {
  /**
   * 日志器：内核的日志都交给它，`kernel.logger` 就是这个对象；须满足 {@link Logger} 写明的要求。
   * 插件管理器（作用域 `plugins`）的日志推迟一个微任务交给它，彼此先后不变：日志回调里发起的管理动作或 `stop()` 看到的是改完之后的状态；插件自己的日志不推迟。
   */
  logger: Logger;
}

/**
 * 内核的主类
 *
 * 只持有内存中的抽象（services / plugins 与各实例的运行配置），
 * 不接触任何外部 I/O。宿主需要的环境能力经 `KernelOptions` 注入。
 *
 * @example
 * // 浏览器/嵌入式：日志器、插件与各自的配置由宿主直接交给内核
 * const kernel = new Kernel({ logger });
 * await Promise.all([kernel.plugins.register(memoryPlugin, { maxItems: 100 }), kernel.plugins.register(agentPlugin)]);
 *
 * // Node 宿主由 @aalis/runtime 提供插件发现、配置文档与 fs/yaml/spawn 实现
 */
export class Kernel {
  /** 激活装配。根激活（host.root）是宿主绑定（{@link bind}）与内置服务的归属，不对外：宿主经 bind 取能力 */
  readonly #host: ActivationHost;
  /** 插件管理面：只有契约列出的方法，经它登记的 watch 算在根激活名下。编排用的内部方法经 #plugins */
  readonly plugins: PluginManagerService;
  readonly #plugins: PluginManager;
  readonly logger: Logger;

  /** 停机做完时落定（根激活关完、记下「已停止」之后）：每次 stop() 交回的都是它 */
  readonly #stopped: Promise<void>;

  constructor(options: KernelOptions) {
    this.logger = options.logger;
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
   * 宿主取根激活绑定的服务接口：与插件同一套描述符与装配，登记归属根激活、随 Kernel 停止撤回。
   * 插件拿的是自己激活的绑定，不复用这里的。
   */
  bind<U extends Uses>(uses: U): BoundOf<U> {
    return this.#host.bind(this.#host.root, uses);
  }

  /**
   * 停止内核。只停一次：每次调用（含清理期间的重入）都返回完整停机的同一 Promise。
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

  /** 是否已开始停机（根激活已被定下要关）：运行中为 false，`stop()` 一开始即 true，停完之后不变 */
  get stopping(): boolean {
    return this.#host.root.resources.disposed;
  }
}
