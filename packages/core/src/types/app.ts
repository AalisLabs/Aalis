// ----- App 服务接口 -----

import type { PluginEntry, PluginState } from './plugin.js';
import type { PluginDefinition } from '../composition/plugin-definition.js';

/**
 * App 生命周期接口
 *
 * 管理类插件在 uses 里声明 `appService` 获取，用于触发应用级操作，无需直接导入 App 类。
 */
export interface AppService {
  /** 停止应用 */
  stop(): Promise<void>;
}

/** 插件管理面 getStatus 返回的一条：一个插件实例此刻的状态 */
export interface PluginStatusEntry {
  name: string;
  instanceId: string;
  /** 展示值（见 {@link PluginDefinition.displayName}） */
  displayName?: unknown;
  state: PluginState;
  reusable?: boolean;
  /**
   * 完整 uses 声明的快照，依赖信息只在这里：所有服务统一参与依赖解析，key 保留 apply 参数名；required 计入激活条件，
   * optional（包了 optional() 的）不参与
   */
  uses: Array<{ key: string; service: string; kind: 'required' | 'optional' }>;
  /**
   * 只在 deactivating 时有：它还在等的别的激活的 id（插件的实例 id，宿主的根是 root）。required 它、被定下要关还没关完的
   * （它等这些关完才开始关），与挂在它服务上、跟随还没摘完的。空数组就是在等它自己这一边：初始化返回、它登记在别处的条目
   * 撤回完、清理返回。core 不计时，卡住时靠这一项看出卡在谁身上
   */
  waitingFor?: string[];
  /** 同 {@link PluginEntry.error} */
  error?: string;
  /** 同 {@link PluginEntry.failure} */
  failure?: unknown;
  // 配置详情（config / configSchema）不属状态摘要——
  // 消费者经 getPlugin(instanceId) 从 entry.config / entry.definition 读取。
}

/**
 * 插件管理服务接口
 *
 * 管理类插件在 uses 里声明 `pluginsService` 获取。内部由 core 的 PluginManager 提供，消费方不应直接 import App 类。
 *
 * 管理动作（register / unload / enable / disable / reload）的返回值同一口径：
 * **false = 主体不在注册表，或本次动作被状态 / 政策规则挡下**；**true = 其余，含主体已在目标态的幂等情形**。
 * 每个 false 分支都已记一笔日志，调用方不必重复，按级别分：
 * - error：注册被拒、该插件或实例因此不会运行——登记选项读不了、定义或实例 id 校验失败（含定义里有另一份 core 造的对象）、
 *   未声明 reusable 的多实例、多实例 id 不是「name:后缀」、注册时配置无效（不是纯对象或无法拷贝）；
 * - warn：重名（重复请求被忽略）、reload 的新定义或新配置无效（在跑的那一次不动）；
 * - debug：主体不在注册表、卸载在途、停机中。
 * 每个动作只等自己这一件：register、enable 等这条登记这一次激活落定（条件没成立的不等：它的某个 required 服务没有没在关
 * 的提供者时留在 pending，它上一次激活还没关完时仍显示 deactivating）；unload、disable 等它关完；reload 等它关完，再与
 * register 一样等它这一次激活。
 * 别的插件的初始化不等。「落定」是结局定下：激活成功；或初始化失败、已开始回滚（不等回滚关完）；或 apply 还没返回
 * 就被停用、卸载、重载、停机、依赖丢失或它所靠的提供者初始化失败拿下。
 * 停机开始后（含停机完成后）新发起的五个管理动作一律立即返回 false，不修改状态或配置。
 * 停机那一刻在跑的插件由那次停机关掉；要等停机做完，在外部 await App.stop()，不要在清理回调里等它。
 *
 * 管理动作只改运行态，不写配置文档。要跨重启保留（启停、新配置），调用方在动作成功后经 host-config
 * 写文档并落盘。
 */
export interface PluginManagerService {
  /** 获取所有已注册插件的状态 */
  getStatus(): PluginStatusEntry[];
  /**
   * 获取单个插件条目：调用时刻的浅快照，之后的状态变化不改它（要最新的就再调一次，或看 getStatus），写它也进不了注册表。
   * `config` 是当前配置的一份拷贝；`definition` 是登记上的定义对象，core 已取定它的字段，改它不生效。换配置、换定义走 reload
   */
  getPlugin(instanceId: string): PluginEntry | undefined;
  /**
   * 重载单个插件：把当前这次激活关掉 → 关完回到 pending → 再起一次。`change.config` 给了就换上新的运行配置，
   * `change.definition` 给了就换上新定义（换代码），都不给就是原样重启：插件要重启自己就调它。
   * 新定义过与登记相同的校验，名字须与这条登记的相同（多实例的登记还须声明 reusable）；新配置须为纯对象并被拷贝。
   * 有一样不过就什么都不动（warn，返回 false）。在跑的这一次带着它起来时的定义与配置关，新的一次按新的起。
   * 停用着的登记只换不起、保持停用并返回 true，启用时按新的起。
   * 不得在本激活关完要等的回调里（apply、onDispose、跟随的清理、`track` 登记的清理）await 要等本激活关完才做得完的
   * 本动作：对象是自身，或是本插件 required 的提供者（直接 required，或隔着别的插件）。提供者等 required 它的插件关完才
   * 开始关，而本激活关完要等这个回调返回，两边互等。onDispose 里要发起就不要等它；apply 里等它要与本激活的 `signal` 赛跑。跟随的清理里同样不要等对被跟随的
   * 提供者的本动作：它要等这个清理落定。
   */
  reload(
    instanceId: string,
    change?: { config?: Record<string, unknown>; definition?: PluginDefinition },
  ): Promise<boolean>;
  /**
   * 启用插件：停用着或记着失败的转回 pending，已经启用的不改状态；都等这条登记这一次激活落定。
   * 不得在插件自己的 apply 内 await 对自身的本动作：它等的正是这一次 apply 落定。
   */
  enable(instanceId: string): Promise<boolean>;
  /** 禁用插件。调用约束同 reload */
  disable(instanceId: string): Promise<boolean>;
  /** 彻底卸载插件：关掉激活，关完从注册表移除（用于市场卸载，区别于 disable 仅置禁用态）。调用约束同 reload */
  unload(instanceId: string): Promise<boolean>;
  /** 注册并尝试激活一份插件定义（多实例经 instanceId 区分；供管理面基于 register/unload 组合实例编排） */
  register(
    definition: PluginDefinition,
    config?: Record<string, unknown>,
    instanceId?: string,
    options?: { disabled?: boolean },
  ): Promise<boolean>;
  /**
   * 插件状态可能变了时调用 fn，含义是「请重读 getStatus」，至少调一次：一条登记被接受、一个管理动作改了登记的状态、
   * 服务变更、一次初始化落定、一次激活关完之后都通知；停机开始之后不通知。回调里再做这些事（重载一个没停用的
   * 插件、其余改了登记状态的管理动作、发布或撤回服务条目）会再通知一次，每次通知都做就停不下来。通知到的时候，那一刻
   * 条件成立的登记都已在初始化中：读到没有 `activating` 的条目，就是那一刻该起的都起来过了。上一次激活还在关的登记那一刻
   * 条件没成立、显示 `deactivating`，它关完之后自己再起；连这些也要等的，等到连 `deactivating` 的条目也没有，一个关不完的
   * 插件会让它一直等。
   * 规则同选择层的 watch：登记时不调；通知后的下一个微任务调，期间的多次合并成一次；已退订的、订阅方已被定下要关的不调；
   * 抛错与拒绝只记在订阅方名下。返回退订，随订阅方的激活撤回
   */
  watch(fn: () => void | Promise<void>): () => void;
}
