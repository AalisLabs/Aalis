import type { Report } from '../types/codes.js';
import type { PluginManagerService } from '../types/management.js';

import { ServiceContainer } from '../primitives/services.js';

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
 * 内核不感知"文件系统 / 进程 / 终端"等任何 I/O 概念，也不认识配置：插件从哪里来、各自的配置是什么、
 * 怎么重启、日志器是什么都是宿主的事，内核只接收注册时交来的插件定义、实例 id 与停用标记，往外只有一个报的出口。
 */
export interface KernelOptions {
  /**
   * 往外报的唯一出口：内核吞掉的错误与经过都交给它，每条是一个信号（见 {@link KernelSignal}），对实现的要求见 {@link Report}。清理与撤回交回的值
   * （`onDispose` 的清理、`follow` 的清理、经 `registrar` 登记的撤回）上读 `then` 抛的错不在其中：那个值按普通返回值处理，
   * 不等也不报。`apply` 与 `watch` 回调交回的值上读 `then` 抛的错照各自的失败报（激活失败、回调抛错）。
   * 插件管理器发出的（登记、启停、卸载、被拒的管理动作、一次激活的结局、谁回到等待、互相等的一组）推迟一个微任务交给它，
   * 彼此先后不变：出口里发起的管理动作或 `stop()` 看到的是改完之后的状态。一次激活里内核当场报的（服务已注册、它吞掉的
   * 清理与回调抛错）与内核起停的不推迟。同一个实例名下因此两种都有。
   */
  report: Report;
}

/**
 * 内核的主类
 *
 * 只持有内存中的抽象（services / plugins），不接触任何外部 I/O。宿主需要的环境能力经 `KernelOptions` 注入。
 * 给插件发配置、读配置文档、发现插件由上面的 @aalis/core 与宿主做。
 *
 * @example
 * const kernel = new Kernel({ report: signal => console.log(signal) });
 * await Promise.all([kernel.plugins.register(memoryPlugin), kernel.plugins.register(agentPlugin, 'agent:second')]);
 */
export class Kernel {
  /** 激活装配。根激活（host.root）是宿主绑定（{@link bind}）与内置服务的归属，不对外：宿主经 bind 取能力 */
  readonly #host: ActivationHost;
  /** 插件管理面：只有契约列出的方法，经它登记的 watch 算在根激活名下。编排用的内部方法经 #plugins */
  readonly plugins: PluginManagerService;
  readonly #plugins: PluginManager;

  /** 停机做完时落定（根激活关完、报出 kernel-stopped 之后）：每次 stop() 交回的都是它 */
  readonly #stopped: Promise<void>;

  constructor({ report: out }: KernelOptions) {
    // 不交回宿主那个函数的返回值：内核里报告常写成箭头函数的返回值，交回的正是要等的地方
    const report: Report = signal => {
      out(signal);
    };
    // 1. 根激活。原语注册表不外露，插件与宿主都经描述符取用
    this.#host = new ActivationHost(new ServiceContainer(), report);
    const { root } = this.#host;
    this.#stopped = root.closed.then(() => report({ code: 'kernel-stopped', instance: '' }));
    const caps = this.#host.bind(this.#host.root, { provide });

    // 2. 插件管理器
    this.#plugins = new PluginManager(this.#host, report);

    // 3. 插件管理服务：与内置三项同一登记规则（根激活、独占），只交出契约列出的方法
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
   * 插件拿的是自己激活的绑定，不复用这里的。`uses` 的键不要叫 `__proto__`：它存不进交回的普通对象。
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
    // 只停一次：停机的同步段里，根激活先于外来代码（abort 监听器、宿主的出口）被定下要关，那里重入读到已在停机，拿到的是
    // 同一个完成对象。同步发起：不能延后一轮微任务，否则管理动作可能抢在进入停机态之前通过前置检查。
    // 先定下、再往外报：出口是宿主的代码，在出口里发起的管理动作此时已一律被拒
    if (!this.stopping) {
      this.#plugins.stop();
      this.#host.root.resources.report({ code: 'kernel-stopping', instance: '' });
    }
    return this.#stopped;
  }

  /** 是否已开始停机（根激活已被定下要关）：运行中为 false，`stop()` 一开始即 true，停完之后不变 */
  get stopping(): boolean {
    return this.#host.root.resources.disposed;
  }
}
