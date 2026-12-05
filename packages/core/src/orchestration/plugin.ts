import type { PluginManagerService, PluginStatusEntry } from '../types/index.js';
import { type PluginEntry, parseInstanceId } from '../types/plugin.js';

import { cloneConfigObject, ownConfigObject } from '../infrastructure/config-values.js';
import { deferredLogger, type Logger, type LogWriter, summarizeError } from '../infrastructure/logger.js';

import {
  assertValidInstanceId,
  type DefinitionSpec,
  type PluginDefinition,
  validateDefinition,
} from '../composition/plugin-definition.js';

import type { Activation } from './activation.js';
import type { ActivationHost } from './activation-host.js';
import { type ActivationDeps, activatePlugin, type PluginRecord, stateOf } from './plugin-activation.js';

/**
 * 插件管理器
 *
 * 每条登记只看自己的条件：目标是启用、上一次激活已经关完、required 服务都有没在关的提供者，就起一次激活，互不相干的同时
 * 初始化。在跑的插件 required 服务没有站得住的提供者时回到 pending（见 {@link PluginManager.#closure}），有了再起。
 * optional 的上下线不改变谁该活着。每个管理动作只等自己这一件。
 */
export class PluginManager implements Omit<PluginManagerService, 'watch'> {
  #plugins = new Map<string, PluginRecord>();
  #logger: LogWriter;
  readonly #host: ActivationHost;
  /** 交给 activatePlugin 用的几样东西（见 ActivationDeps），构造一次 */
  readonly #deps: ActivationDeps;
  /** 排着的那一次评估（见 {@link #request}）；没有排着时为空 */
  #evaluation?: Promise<void>;
  /** 没在关的登记方自行撤回过条目、还没判谁因此站不住的服务名（见 {@link #retire}） */
  readonly #withdrawn = new Set<string>();
  /**
   * required 某个服务的登记：服务名 → 声明了 required 它的登记。只为快：判谁站不住时从变动过的服务往外找（见
   * {@link #closure}），不把全部在跑的插件看一遍
   */
  readonly #requirers = new Map<string, Set<PluginRecord>>();
  /**
   * 下一次评估要判该不该起的登记。一条登记的条件只会在这几件事之后成立：它刚登记、被启用，它被拿下之后放开了（激活
   * 关完；没有激活可关的当场放开），它缺的那个 required 服务有了新登记。所以只看这些，不把全部登记扫一遍：判该不该起的
   * 代价随变化的多少涨，不随登记的总数涨
   */
  readonly #due = new Set<PluginRecord>();
  /** 缺某个服务的登记：服务名 → 判该不该起时缺它的登记（见 {@link #open}）。这个服务有了新登记时交回待判 */
  readonly #blocked = new Map<string, Set<PluginRecord>>();
  /** watch 的订阅：每次评估做完逐个 poke（见 {@link #request}） */
  readonly #watchers = new Set<() => void>();

  /**
   * 见 {@link PluginManagerService.watch}。by 是订阅方的激活：契约里的 watch 由 App 按调用方配好再交出，宿主经 app.plugins 登记的算在根激活名下。
   * 排着评估时这一次不送：通知排上之后又来了评估请求，可能有登记的条件刚成立、还没起，那次评估做完会再通知。回调被调时
   * 条件成立的登记因此都已在初始化中
   */
  watch(fn: () => unknown, by: Activation): () => void {
    const hook = (poke: () => void) => {
      this.#watchers.add(poke);
      return () => this.#watchers.delete(poke);
    };
    return by.resources.watch('plugins', hook, () => (this.#evaluation ? undefined : fn()));
  }

  constructor(host: ActivationHost, logger: Logger) {
    this.#host = host;
    // 状态改到一半时记的日志推迟交给宿主（见 deferredLogger）；交给编排层自由函数的也是这一个
    this.#logger = deferredLogger(logger.child('plugins'));
    this.#deps = {
      host,
      logger: this.#logger,
      fall: entry => void this.#takeDown(entry),
      released: entry => this.#released(entry),
    };
    host.runtime.watchServices((name, change) => {
      // 谁该起只随新登记变：缺这个服务的登记交回待判。谁站不住只随自行撤回变（见 #retire）
      if (change === 'registered') {
        for (const entry of this.#blocked.get(name) ?? []) this.#judge(entry);
        this.#blocked.delete(name);
      } else if (change === 'withdrawn') this.#withdrawn.add(name);
      this.#request();
    });
  }

  /**
   * 请求一次评估（见 {@link #evaluate}）。登记、管理动作、服务变更、一次初始化落定、一次激活关完，凡是可能改变
   * 「谁该活着」的都只做这一件事。评估在下一个微任务里做，期间的请求并进同一次：它只看注册表与容器那一刻的样子，合并不丢信息。
   *
   * 不在请求方的同步段里做，于是：跟随（follow、registrar）总是先于评估收敛（最外层那次服务变更返回之前），提供者自行撤回 required 服务时
   * 依赖方挂在它上面的跟随先清理、之后才被定下要关；插件的 apply 也不在登记它的调用方的栈上执行。
   */
  #request(): void {
    this.#evaluation ??= Promise.resolve().then(() => {
      this.#evaluation = undefined;
      this.#evaluate();
      // 做完就通知订阅方：没送出去的那些通知（见 watch）等的就是这一次
      for (const poke of this.#watchers) poke();
    });
  }

  /**
   * 评估：照此刻的注册表与容器，把站不住的成批拿下，把条件成立的登记逐个起，待判的判完为止。都不等：关闭与
   * 初始化各自进行，落定时各自再请求一次评估。这是除管理动作、初始化失败与停机之外唯一拿下激活的地方，也是唯一起激活的地方。
   *
   * 先拿下、后起：判每一条之前站不住的都已当场被定下要关，所以判到一条登记的那一刻没在关的提供者都站得住，条件成立的
   * 登记这时它 required 的每个服务都有一家站得住的提供者。逐个现判：前一个的 apply 同步段里可能卸载、停用了后面的，也可能
   * 撤回了服务条目；途中新记下的（前一个发布了服务、登记了插件）接着判。
   * 停机之后照常评估也无事可做：在跑的都已被定下要关，没有谁可拿下，也不再起（见 {@link #open}）。
   */
  #evaluate(): void {
    this.#retire();
    for (const entry of this.#due) {
      this.#due.delete(entry);
      if (this.#open(entry)) this.#start(entry);
      this.#retire();
    }
  }

  /** 把一条登记交给下一次评估判该不该起（见 {@link #due}） */
  #judge(entry: PluginRecord): void {
    this.#request();
    this.#due.add(entry);
  }

  /**
   * 把站不住的活插件成批拿下（关完之后回到 pending），到没有新的自行撤回为止：拿下时断开的取消信号，监听里可能再撤回服务条目。
   * 在跑的插件只会在两件事之后变得站不住。一是某个激活被定下要关：定下的那一处（管理动作、初始化失败、这里、停机）当场把随之
   * 站不住的一起定下，它之后撤掉条目时谁也不受影响，判站不站得住本来就不算已定下要关的激活的条目（见 {@link #lost}）。
   * 二是没在关的登记方自行撤回了条目：只有这一件要在这里判。记下的是被撤回的服务名，判的时候只从 required 它们的插件
   * 往外看（见 {@link #closure}）
   */
  #retire(): void {
    while (this.#withdrawn.size > 0) {
      const retiring = this.#closure([]);
      if (retiring.length === 0) continue;
      // 点名每个插件缺的服务：这一批 required 的服务各判一次，不逐个插件重判
      const leaving = new Set(retiring.map(entry => entry.activation!.owner));
      const unmet = new Set(retiring.flatMap(entry => entry.spec.required));
      for (const name of unmet) if (!this.#lost(name, leaving)) unmet.delete(name);
      for (const entry of retiring) {
        const lacks = entry.spec.required.find(name => unmet.has(name));
        this.#logger.info(`依赖 "${lacks}" 不可用，插件回到等待: ${entry.instanceId}`);
      }
      this.#host.order.decide(
        retiring.map(entry => entry.activation!),
        this.#logger,
      );
    }
  }

  /**
   * 这条登记该起一次激活：它是 pending（目标是启用、没有记着失败、没有被卸载或被停机关掉、上一次激活已经关完）、没有在停机，
   * 并且每个 required 服务都有一家没在关的提供者（与判站不站得住同一个判据，见 {@link #lost}）。上一次激活还没关完时显示的是
   * deactivating，不起：新旧实例同 id 并存会让同名服务重复登记、偏好按 id 二义。已定下要关的提供者不算：只剩它时等它撤回
   * 登记、别人发布之后再判；另有别家时照常起，它开始关之前调用可能仍打到它，与已经在跑的插件相同。optional 不在条件里。
   *
   * 只差服务的，记在缺的头一个服务名下，那个服务有了新登记再判：新登记是「没有没在关的提供者」变成「有」的唯一一条路
   * （正在关的不会变回没在关，已被定下要关的激活登记不上）。别的 required 服务来了不必判，缺的这一个没来条件就不成立；
   * 它来的时候另有缺的，改记到那一个名下。
   */
  #open(entry: PluginRecord): boolean {
    if (stateOf(entry) !== 'pending' || this.#host.root.resources.disposed) return false;
    const lacks = entry.spec.required.find(name => this.#lost(name));
    if (lacks === undefined) return true;
    this.#blocked.set(lacks, (this.#blocked.get(lacks) ?? new Set()).add(entry));
    return false;
  }

  /**
   * 起一次激活，不等它；activatePlugin 返回（apply 落定、状态写完）之后再请求一次评估。登记上记下「这次激活落定」供
   * 管理动作等：成功；失败、已发起回滚；或 apply 还没返回就被拿下（取消信号断开）。被拿下的不等 apply：它的关闭与
   * 去向归拿下它的那一处。
   */
  #start(entry: PluginRecord): void {
    const landing = activatePlugin(entry, this.#deps);
    void landing.then(() => this.#request());
    // 同步段已挂上本次激活；清引用最早在一个微任务之后
    entry.landing = Promise.race([landing, entry.activation!.resources.whenAborted]);
  }

  /**
   * 等这条登记自己的这一件：排着的那次评估里它起了激活的，等那次激活落定（见 {@link #start}）；条件没成立的（某个
   * required 服务没有没在关的提供者，或上一次激活还没关完）不等。apply 不返回的激活没有时限，一直等到它被拿下。
   */
  async #landed(entry: PluginRecord): Promise<void> {
    await this.#evaluation;
    await entry.landing;
  }

  /**
   * 注册一个插件
   *
   * @param definition 插件定义（definePlugin 的产物）
   * @param config    实例配置，原样生效（入参会被拷贝，调用方之后改它不影响实例）
   * @param instanceId 实例 ID（多实例时为 `name:suffix`，留空则使用 definition.name）
   * @param options.disabled 以禁用态登记，不激活；之后经 enable 启用
   * @returns 见 {@link PluginManagerService}
   */
  register(
    definition: PluginDefinition,
    config?: Record<string, unknown>,
    instanceId?: string,
    options?: { disabled?: boolean },
  ): false | Promise<true> {
    // 先完成会执行外部代码的四步（读选项、读定义的字段、拷配置、派生子日志器：getter、Proxy 陷阱与宿主日志器的 child
    // 都在这里），之后的检查与写入之间不再有：外部代码重入登记同一 id 时，查重看得到它。选项读不了、定义校验不过、配置
    // 拷不了的记 error、返回 false。手写的定义对象（没经 definePlugin）在这里补上同一道校验
    let disabled: boolean;
    let spec: DefinitionSpec;
    try {
      disabled = options?.disabled === true;
      spec = validateDefinition(definition);
      if (instanceId !== undefined) assertValidInstanceId(instanceId);
    } catch (err) {
      this.#logger.error('插件的定义、实例 id 或登记选项无效，拒绝注册:', err);
      return false;
    }
    const id = instanceId ?? spec.name;
    // 不传即 {}；不是纯对象的、环状引用、读取抛错的 getter 或 Proxy 都拒收
    let copy: Record<string, unknown>;
    try {
      copy = config === undefined ? {} : ownConfigObject(config);
    } catch (err) {
      this.#logger.error(`插件 "${id}" 的配置无效，拒绝注册:`, err);
      return false;
    }

    const logger = this.#host.root.logger.child(id);

    if (this.#host.root.resources.disposed) return this.#refuse('register', id, '处于停机态');
    if (this.#plugins.has(id)) {
      this.#logger.warn(`插件 "${id}" 已注册，跳过`);
      return false;
    }
    // 多实例的 id 须为「name:后缀」：宿主按 id 的前缀找回定义（parseInstanceId），别的形状还会占掉别的插件的 id
    if (id !== spec.name) {
      if (!spec.reusable) {
        this.#logger.error(`插件 "${spec.name}" 未声明 reusable，不允许多实例注册 "${id}"`);
        return false;
      }
      const { moduleName, suffix } = parseInstanceId(id);
      if (moduleName !== spec.name || !suffix) {
        this.#logger.error(`插件 "${spec.name}" 的多实例 id 须为 "${spec.name}:<后缀>"，拒绝注册 "${id}"`);
        return false;
      }
    }
    const entry: PluginRecord = { definition, spec, instanceId: id, config: copy, logger, enabled: !disabled };
    this.#plugins.set(id, entry);
    for (const name of spec.required) this.#requirers.set(name, (this.#requirers.get(name) ?? new Set()).add(entry));
    this.#logger.info(disabled ? `插件已注册(禁用): ${id}` : `插件已注册: ${id}`);
    this.#judge(entry);
    return finish(this.#landed(entry));
  }

  /**
   * 卸载一个插件
   *
   * @returns 口径见 {@link PluginManagerService}：false = 注册表里没有这个实例或已进入停机态；其余受理（含卸载已在途时等
   *   那一次做完：兑现时该实例已关完并离开注册表）
   */
  unload(instanceId: string): false | Promise<true> {
    const entry = this.#target('unload', instanceId, true);
    if (!entry) return false;

    // 已有卸载在途：不再拿下一次，等它关完（关完的那一刻它已离开注册表）。被卸载的登记没有激活时，它在拿下它的那个同步段
    // 末尾才放开：那一段里断开的取消信号，监听重入到这里时没有激活可等
    if (entry.disposed) return finish(entry.activation?.closed);

    // 关完之后才离开注册表（见 #released）：注册表是登记查重的依据（plugins.has(id)），提前摘除会让同一个 id 在旧激活
    // 还在关的时候重新登记，新旧实例同 id 并存：同名服务重复 provide、偏好按 contextId 二义。
    entry.disposed = 'unload';
    this.#logger.info(`插件已卸载: ${instanceId}`);
    return finish(this.#takeDown(entry));
  }

  /**
   * entry 的激活关完了（被拿下时本来就没有激活的，当场就是）：卸载的离开注册表，其余的交给下一次评估判该不该再起。
   * 与激活关完在同一个同步段里：订阅方读到它不再是 deactivating 的时候，这次评估已经排上
   */
  #released(entry: PluginRecord): void {
    entry.activation = undefined;
    if (entry.disposed === 'unload') {
      this.#plugins.delete(entry.instanceId);
      this.#unindex(entry);
    }
    this.#judge(entry);
  }

  /**
   * 把这条登记从它 required 的各个服务名下摘掉（见 {@link #requirers}），连同它缺着的那一个服务名下的记录（见 {@link #blocked}）：
   * 登记离开注册表、或要换定义时
   */
  #unindex(entry: PluginRecord): void {
    for (const name of entry.spec.required) {
      this.#blocked.get(name)?.delete(entry);
      this.#requirers.get(name)?.delete(entry);
    }
  }

  /**
   * 拿下一个主体的唯一写法，返回时主体自己已经关完：管理动作（unload / disable / reload）与初始化失败都走这里，调用方先把
   * 主体的去向写在登记上（目标、失败、卸载）。主体的激活连同去掉它之后站不住的活插件（见 {@link #closure}）一起被定下要关：
   * required 它的先关完，它才开始关（见 ClosingOrder）；仍在初始化的同样关掉重来。仍站得住的插件不在其中，提供者撤回登记
   * 之后它的调用打到剩下的那一家。只等主体。此前就站不住、还没被评估拿下的也在这一批。
   *
   * 状态当场变了（被定下要关的显示 deactivating），随即请求一次评估：订阅方得到通知，别的登记照常起。这一批的每一条在
   * 自己关完时交回待判（见 {@link #released}）：该再起的各自再起，重载的主体也在其中。
   */
  async #takeDown(entry: PluginRecord): Promise<void> {
    this.#host.order.decide(
      this.#closure([entry]).flatMap(item => item.activation ?? []),
      this.#logger,
    );
    this.#request();
    if (entry.activation) await entry.activation.closed;
    else this.#released(entry);
  }

  /**
   * 管理动作被前置检查挡下时记 debug 而非 warn：这不是故障，调用方（WebUI 路由、市场卸载流程）常在探测，
   * 停机中的请求常见于收尾路径。
   */
  #refuse(action: string, instanceId: string, why: string): false {
    this.#logger.debug(`${action}: 插件 "${instanceId}" ${why}`);
    return false;
  }

  /**
   * 管理动作的前置检查，依次为：不在注册表、停机中（根激活已被定下要关）、卸载在途，挡下时经 {@link #refuse}
   * 记一笔并返回 false。停机先于后一项：清理回调里的 unload 若去等在途的卸载，会与停机互等。
   * 卸载在途的登记不再接管理动作：它关完就离开注册表。
   * joinDisposed 时交回这条登记，由 unload 等在途的那一次。
   */
  #target(action: string, instanceId: string, joinDisposed = false): PluginRecord | false {
    const entry = this.#plugins.get(instanceId);
    if (!entry) return this.#refuse(action, instanceId, '不在注册表');
    if (this.#host.root.resources.disposed) return this.#refuse(action, instanceId, '处于停机态');
    if (entry.disposed && !joinDisposed) return this.#refuse(action, instanceId, '卸载在途');
    return entry;
  }

  /**
   * 去掉 leaving（不给就是没有谁要走）与已定下要关的提供者之后，该服务是否已无人提供。已定下要关的不算在：只剩它时使用方
   * 不一起定下的话，提供者不会等它，它清理时服务已全部撤下；也不靠它起新的激活
   */
  #lost(name: string, leaving?: { has(owner: symbol): boolean }): boolean {
    return !this.#host.runtime.services.survives(name, owner => leaving?.has(owner) || this.#host.closing(owner));
  }

  /**
   * 一起被拿下的一批：seeds，加上去掉它们之后站不住的活插件（已激活，或仍在初始化）。站得住按归纳定义：每个 required 服务
   * 都有一家站得住的提供者（宿主根登记的恒站得住；seeds 的、已定下要关的不算）。只靠自己的登记、或只靠互相提供撑着的
   * 证明不了，随这一批被拿下。依赖丢失与管理动作共用。
   *
   * 只看可能受牵连的活插件，为的是快，结果与把全部活插件判一遍相同。不这样做，每次自行撤回、每个管理动作都要把在跑的
   * 插件整个过一遍；一个动作带出很多次自行撤回时（很多提供者被拿下，跟着它们的插件各撤回一条），代价按两者的乘积涨。
   * 为此记两张表：服务名 → required 它的登记（{@link #requirers}），清理归属 → 它名下此刻有条目的服务名（ServiceContainer.offered）。
   *
   * 受牵连的找法：变动过的服务（seeds 登记着的、有条目被自行撤回的）被谁 required，这些插件登记着的服务又被谁 required，
   * 层层往外。不在其中的插件，它 required 的服务一个都没有变动，原先怎么站得住现在还怎么站得住：判这一次之前没在关的
   * 活插件都站得住，每次有激活被定下要关、每次自行撤回之后都判过。
   *
   * 在受牵连的插件里，从 seeds 与它们的登记都不算数起往外证明：每个插件记还缺几个服务，一个不缺的
   * 站得住，它登记的服务就此有人提供，等这个服务的插件各少缺一个。每个变动过的服务看一遍它的登记（离了这一批就没人提供的再取一遍归属），
   * 受牵连插件的每条 required 声明数进、数出至多各一次：代价随受牵连的插件与它们的声明、登记的条数涨，不随登记的总数涨
   */
  #closure(seeds: PluginRecord[]): PluginRecord[] {
    const { services } = this.#host.runtime;
    // 变动过的服务名，边找边添（Set 的遍历会走到途中添进来的）
    const shaken = new Set(this.#withdrawn);
    this.#withdrawn.clear();
    for (const seed of seeds)
      if (seed.activation) for (const name of services.offered(seed.activation.owner)) shaken.add(name);
    const reached = new Set<PluginRecord>();
    for (const name of shaken)
      for (const entry of this.#requirers.get(name) ?? [])
        if (running(entry) && !seeds.includes(entry) && !reached.has(entry)) {
          reached.add(entry);
          for (const more of services.offered(entry.activation!.owner)) shaken.add(more);
        }
    const live = [...reached];
    // 这一批里可能离开的激活，各记它登记了哪些离了这一批就没人提供的服务
    const offers = new Map<symbol, string[]>();
    for (const entry of [...seeds, ...live]) if (entry.activation) offers.set(entry.activation.owner, []);
    // 离了这一批就没人提供的服务，名下记等它的活插件
    const waiting = new Map<string, PluginRecord[]>();
    for (const name of shaken) {
      if (!this.#lost(name, offers)) continue;
      waiting.set(name, []);
      for (const owner of services.ownersOf(name)) offers.get(owner)?.push(name);
    }
    const lacking = new Map<PluginRecord, number>();
    for (const entry of live) {
      const lost = entry.spec.required.filter(name => waiting.has(name));
      for (const name of lost) waiting.get(name)!.push(entry);
      lacking.set(entry, lost.length);
    }
    const standing = live.filter(entry => lacking.get(entry) === 0);
    for (const entry of standing)
      for (const name of offers.get(entry.activation!.owner)!)
        for (const waiter of waiting.get(name)!.splice(0)) {
          lacking.set(waiter, lacking.get(waiter)! - 1);
          if (lacking.get(waiter) === 0) standing.push(waiter);
        }
    return [...seeds, ...live.filter(entry => lacking.get(entry)! > 0)];
  }

  /**
   * 启用一个已禁用的插件
   */
  enable(instanceId: string): false | Promise<true> {
    const entry = this.#target('enable', instanceId);
    if (!entry) return false;
    // 停用着或记着失败的改回启用、清掉失败；旧激活还在关的这时也不起（见 #open），它关完之后的评估会把它接上。
    // 已经启用的不改，也不请求评估，同样等它这一次落定：正在初始化的等它，条件刚成立、还没轮到评估的等那次评估起它
    if (!entry.enabled || entry.failure !== undefined) {
      entry.enabled = true;
      entry.failure = undefined;
      this.#logger.info(`插件已启用: ${instanceId}`);
      this.#judge(entry);
    }
    return finish(this.#landed(entry));
  }

  /**
   * 禁用一个活跃的插件
   */
  disable(instanceId: string): false | Promise<true> {
    const entry = this.#target('disable', instanceId);
    if (!entry) return false;
    // 已经禁用：还在关的等它关完
    if (!entry.enabled) return finish(entry.activation?.closed);

    entry.enabled = false;
    entry.failure = undefined;
    this.#logger.info(`插件已禁用: ${instanceId}`);
    return finish(this.#takeDown(entry));
  }

  /**
   * 获取所有已注册插件的状态
   *
   * 返回类型即 PluginManagerService 接口的 PluginStatusEntry（types/app.ts），
   * 编译期保证两边不漂移。
   */
  getStatus(): PluginStatusEntry[] {
    // 状态摘要只含内核事实。配置详情（config / configSchema）与展示元数据（subsystem / extends）
    // 由消费者经 getPlugin(instanceId) 从 entry.config / entry.definition 读取——core 状态契约不携带。
    // 定义的各项取自取定的那份（登记时，或 `reload` 换定义时）；每次交出新的数组与对象，调用方改它们碰不到注册表
    return [...this.#plugins.values()].map(entry => {
      const state = stateOf(entry);
      return {
        name: entry.spec.name,
        instanceId: entry.instanceId,
        displayName: entry.spec.displayName,
        state,
        reusable: entry.spec.reusable,
        uses: entry.spec.deps.map(dep => ({ ...dep })),
        waitingFor: state === 'deactivating' ? entry.activation!.waitingFor : undefined,
        error: errorOf(entry.failure),
        failure: entry.failure,
      };
    });
  }

  /** 获取单个插件：调用时刻的浅快照，不含内部记录（见 {@link PluginManagerService.getPlugin}） */
  getPlugin(instanceId: string): PluginEntry | undefined {
    const entry = this.#plugins.get(instanceId);
    if (!entry) return undefined;
    const { definition, config, failure } = entry;
    const state = stateOf(entry);
    return { definition, instanceId, config: cloneConfigObject(config), state, error: errorOf(failure), failure };
  }

  /**
   * 重载一个插件，口径见 {@link PluginManagerService.reload}。等新的这一次激活落定（关完之后条件没成立的不等，见
   * {@link #landed}）；记着失败的清掉失败再试。
   *
   * 校验过了当场换到登记上：在跑的这次激活关闭的先后看它自己的依赖声明（见 ClosingOrder），之后谁站得住按新定义算。
   * 去掉本插件之后站不住的活插件（见 {@link #closure}）随之重启：先于本插件关完，本插件重新发布服务之后各自再起；
   * 仍站得住的不重启，空档里的调用打到剩下的那一家，本插件回来后按挑选规则再定。
   */
  reload(
    instanceId: string,
    change?: { config?: Record<string, unknown>; definition?: PluginDefinition },
  ): false | Promise<true> {
    // 先做完会执行外来代码的几步（读 change 与新定义的字段、拷新配置：getter 与 Proxy 陷阱都在这里），之后的判定与写入
    // 之间不再有（与登记同一做法）。入参可能是调用方还要继续用的活对象，注册表持有自己的拷贝
    let swap: Pick<PluginRecord, 'definition' | 'spec'> | undefined;
    let config: Record<string, unknown> | undefined;
    try {
      const definition = change?.definition;
      if (definition !== undefined) swap = { definition, spec: validateDefinition(definition) };
      const next = change?.config;
      if (next !== undefined) config = ownConfigObject(next);
    } catch (err) {
      this.#logger.warn(`reload: 插件 "${instanceId}" 的新定义或新配置无效，不重载:`, err);
      return false;
    }
    const entry = this.#target('reload', instanceId);
    if (!entry) return false;
    // 换的是同一个插件的定义：名字不同的是另一个插件，走卸载加登记。多实例的登记与登记时同一条要求
    if (swap && (swap.spec.name !== entry.spec.name || (instanceId !== swap.spec.name && !swap.spec.reusable))) {
      this.#logger.warn(
        `reload: 定义 "${swap.spec.name}" 换不到插件 "${instanceId}" 上（名字须与登记的相同，多实例须声明 reusable），不重载`,
      );
      return false;
    }
    if (swap) {
      this.#unindex(entry);
      Object.assign(entry, swap);
      for (const name of swap.spec.required)
        this.#requirers.set(name, (this.#requirers.get(name) ?? new Set()).add(entry));
    }
    if (config) entry.config = config;
    entry.failure = undefined;
    // 停用着的只换不起：状态条目里取自定义的几项可能变了，评估之后订阅方收到通知
    this.#request();
    if (!entry.enabled) return Promise.resolve(true as const);
    return this.#restart(entry);
  }

  /** 重载的后半：关掉在跑的这一次，关完之后与登记一样等新的这一次（见 {@link #landed}） */
  async #restart(entry: PluginRecord): Promise<true> {
    await this.#takeDown(entry);
    await this.#landed(entry);
    return true;
  }

  /**
   * 停机在管理器里的这一步（对外的语义见 App.stop，它保证只调一次）：把还没被拿下的插件激活记成被停机关掉，与宿主的
   * 根激活同一批定下要关。根设上关闭标记就是停机态，在这之前不执行外来代码（取消信号的监听在账记完之后才调）。
   */
  stop(): void {
    const live = [...this.#plugins.values()].filter(running);
    for (const entry of live) entry.disposed = 'stop';
    this.#host.order.decide([...live.map(entry => entry.activation!), this.#host.root], this.#logger);
  }
}

/**
 * 受理了的管理动作交给调用方的 Promise：等 work 落定，之后兑现 true。被拒的在动作的同步段里就判定了（判定不等任何东西），
 * 当场返回 false、不经这里
 */
async function finish(work?: Promise<unknown>): Promise<true> {
  await work;
  return true;
}

/** 有激活在跑、没被定下要关的登记：已激活的，与仍在初始化的 */
function running(entry: PluginRecord): boolean {
  return entry.activation !== undefined && !entry.activation.resources.disposed;
}

/** 投影给管理面的失败说明：由 failure 现算 */
function errorOf(failure: unknown): string | undefined {
  return failure === undefined ? undefined : summarizeError(failure);
}
