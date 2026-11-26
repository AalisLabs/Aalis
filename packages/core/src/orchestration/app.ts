import type { PluginManagerService } from '../types/app.js';

import { ServiceContainer } from '../primitives/services.js';

import type { Activation } from './activation.js';
import { ActivationHost } from './activation-host.js';
import { appService, narrow, pluginsService } from './host-services.js';
import { PluginManager } from './plugin.js';
import { provide } from '../composition/core-services.js';
import type { BoundOf, Uses } from '../composition/descriptors.js';
import type { PluginDefinition } from '../composition/plugin-definition.js';
import { DefaultLogger, type Logger, LogHub, type LogLevel, quietLogger } from '../infrastructure/logger.js';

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
   * 注入自定义 Logger 实现（如 pino/winston 适配对象）。
   * 注入后 core 不再写 LogHub 管线——runtime 的 console/file/webui sink
   * 监听的是 LogHub，是否对接由注入方自理。缺省 = DefaultLogger（写入 logHub）。要按 App 固定日志时间戳，
   * 注入 `new DefaultLogger('aalis', level, hub, now)`。
   * 注入的与缺省的都由 App 包一层再用：日志方法抛错或返回被拒的 Promise 不传进 core 与插件，`child` 派生失败（抛错，或派生出的不是日志器）时沿用上一层，`app.logger` 也是包过的这层。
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

  /** 停机只做一次：重入返回同一 Promise；完成后仍保留，再调 stop() 立即落定 */
  #stopping?: Promise<void>;

  constructor(options: AppOptions) {
    this.logger = quietLogger(
      options.logger ?? new DefaultLogger('aalis', options.logLevel ?? 'info', options.logHub ?? LogHub.default),
    );
    // 1. 根激活。原语注册表不外露，插件与宿主都经描述符取用
    this.#host = new ActivationHost(new ServiceContainer(), this.logger);
    const caps = this.#host.bind(this.#host.root, { provide });

    // 2. 插件管理器
    this.#plugins = new PluginManager(this.#host, this.logger);

    // 3. 宿主服务：与内置五项同一登记规则（根激活、独占），只交出契约列出的方法
    caps.provide.use(appService, narrow(this, ['stop']), { exclusive: true });
    const managing = narrow(this.#plugins, [
      'getStatus',
      'getPlugin',
      'bounce',
      'updateConfig',
      'enable',
      'disable',
      'unload',
      'register',
    ]);
    const managingFor = (by: Activation): PluginManagerService => ({
      ...managing,
      watch: fn => this.#plugins.watch(fn, by),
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
   * 登记当场生效；随后的那次评估里它的 required 服务都有没在关的提供者的，起一次激活，本方法等这次激活落定（成功；失败、
   * 已开始回滚，不等回滚关完；或 apply 还没返回就被拿下）才 resolve，不等别的插件。那次评估里条件没成立的留在 pending、
   * 不等，之后条件成立时自己起。连着登记多个时它们各自起、同时初始化。apply 不返回的激活没有时限：本方法一直等，直到
   * 它被拿下。
   *
   * @param definition 插件定义（definePlugin 的产物）
   * @param config     实例配置（纯对象，不传即 {}），原样生效：core 不合并默认值，也不读配置文档（那是宿主的事）
   * @param instanceId 实例 ID（多实例时为 `name:suffix`，留空则使用 definition.name）
   * @param options.disabled 以禁用态登记（宿主按配置文档的禁用名单传入）
   * @returns 同 `plugins.register`：false = 被拒（重名、未声明 reusable 的多实例、多实例 id 不是 name:后缀、校验失败等），拒因已记一笔
   */
  plugin(
    definition: PluginDefinition,
    config?: Record<string, unknown>,
    instanceId?: string,
    options?: { disabled?: boolean },
  ): Promise<boolean> {
    return this.#plugins.register(definition, config, instanceId, options);
  }

  /**
   * 停止应用。只停一次：每次调用（含清理期间的重入）都返回完整停机的同一 Promise。
   *
   * 先让插件管理进入停机态（之后管理动作一律拒绝、不再起新的激活），随即执行停机计划：停机那一刻在跑的插件由这张计划关，
   * 之前已被管理动作、依赖丢失或初始化失败拿下、还没关完的，计划等它们关完。
   *
   * 清理回调不得 await 或返回该 Promise，否则会等待自身。仍在初始化的插件在进入停机态的同一个同步段里 abort。
   */
  stop(): Promise<void> {
    if (this.#stopping) return this.#stopping;
    // 只停一次：先交出完成对象，再同步启动停机。停机的同步段里会执行外部代码（宿主日志器、abort 监听器），那里重入只能拿到
    // 这次的完成对象，不会再启动一次。同步启动：不能延后一轮微任务，否则管理动作可能抢在进入停机态之前通过前置检查
    let resolve!: () => void;
    let reject!: (reason: unknown) => void;
    const done = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    this.#stopping = done;
    void this.#runStop().then(resolve, reject);
    return done;
  }

  /** 应用是否已开始停机：运行中为 false，`stop()` 一开始即 true（宿主重启时发起的也一样），停完之后不变 */
  get stopping(): boolean {
    return this.#stopping !== undefined;
  }

  async #runStop(): Promise<void> {
    // 先进入停机态、排好停机计划再记日志：日志器是宿主的代码，它在回调里发起的管理动作此时已一律被拒
    const closed = this.#plugins.stop();
    this.logger.info('正在停止...');
    await closed;
    this.logger.info('已停止');
  }
}
