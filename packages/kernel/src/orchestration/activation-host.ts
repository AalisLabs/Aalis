import { KernelError, type Report } from '../types/codes.js';

import type { ServiceContainer } from '../primitives/services.js';

import { Resources } from '../resources/resources.js';

import { createSelection } from '../composition/binding.js';
import { builtinProviders, provide } from '../composition/builtins.js';
import { type BoundOf, type Dependency, dependencies, type Uses } from '../composition/descriptors.js';
import type { ServiceChange, ServiceRuntime } from '../composition/runtime.js';

import { Activation } from './activation.js';
import { ClosingOrder } from './closing.js';

/** 激活的创建、装配与关闭先后。能力实现留在各描述符，资源清理留在 Resources。 */
export class ActivationHost {
  readonly runtime: ServiceRuntime;
  readonly root: Activation;
  /** 激活之间的关闭先后：定下要关（decide）之后各自什么时候开始关 */
  readonly order: ClosingOrder;
  /** 在册的激活（含根），按清理归属的身份；关完的那一刻除名 */
  readonly owners = new Map<symbol, Activation>();
  readonly #report: Report;
  /**
   * 执行 run，随后把排着的服务变更送给看那个服务的订阅；run 途中与送的途中再来的只排着，由最外层这一次送完。
   * 一次服务变更用它送；一次激活切断对外登记、驱动挂在它上面的跟随交接也在它里面做（见 #make 的 cut），交接的每一遍各一次
   */
  readonly #gather: (run: () => void) => void;

  constructor(services: ServiceContainer, report: Report) {
    this.#report = report;
    // 订阅按只看哪个服务分开放，不分服务的（只有插件管理器）在 undefined 名下。一次变更只调不分服务的与看这个服务的：
    // 订阅很多、各看各的服务时不把全部订阅调一遍。不分服务的在变更发生时当场调：插件管理器只记账、不执行外来代码，
    // 跟随回调里再发起的管理动作看到的总是记过之后的，送的途中引出的变更也一样。看这个服务的排队送。
    // 名下的集合建了就留着：送的途中退订、又订阅同一个服务的，落在正被遍历的那个集合里，这一次里照样调到
    const watchers = new Map<string | undefined, Set<(name: string, change?: ServiceChange) => void>>();
    // 还没送给看它的订阅的服务名。送的途中再来的（跟随者在挂载或清理里又发布、撤回了服务）排在后面，由正在送的那一次接着送完：
    // 通知不嵌套，跟随一级套一级时调用栈不随级数涨。最外层那次变更返回时，它引出的跟随都已收敛
    const queue: string[] = [];
    let sending = false;
    this.#gather = run => {
      if (sending) return run();
      sending = true;
      try {
        run();
        for (const next of queue) for (const watcher of watchers.get(next) ?? []) watcher(next);
      } finally {
        queue.length = 0;
        sending = false;
      }
    };
    this.runtime = {
      services,
      serviceChanged: (name, change) => {
        for (const watcher of watchers.get(undefined) ?? []) watcher(name, change);
        this.#gather(() => queue.push(name));
      },
      watchServices: (watcher, only) => {
        const set = watchers.get(only) ?? new Set();
        watchers.set(only, set.add(watcher));
        return () => set.delete(watcher);
      },
    };
    this.order = new ClosingOrder(services, this.owners);
    this.root = this.#make('root', '');
    this.root.ready = true;
    const providers = builtinProviders(this.runtime, (identity, name) => this.caller(identity, name));
    // 自举：provide 的提供者须先在容器里，根才能经 uses 取到 provide；其余两项与第三方服务同走 provide
    this.runtime.services.register(provide.name, providers.provide, 'root', this.root.owner, { exclusive: true });
    const root = this.bind(this.root, { provide });
    for (const [descriptor, provider] of providers.rest) root.provide.use(descriptor, provider, { exclusive: true });
  }

  /** 按身份认出调用方的激活；认不出就抛错 */
  caller(identity: symbol, name: string): Activation {
    const activation = this.owners.get(identity);
    if (!activation) throw new KernelError({ code: 'builtin-unknown-identity', service: name });
    return activation;
  }

  /**
   * 插件激活：位次是它的 id。这里不执行外来代码。closed 在它关完的那一刻同步调用：
   * 这时它已除名，等它的激活已得知；progressed 见 Activation.progressed
   */
  create(id: string, closed: () => void, progressed: () => void): Activation {
    return this.#make(id, id, closed, progressed);
  }

  #make(id: string, seat: string, closed?: () => void, progressed?: () => void): Activation {
    const owner = Symbol(id);
    const runtime = this.runtime;
    const resources = new Resources(seat, this.#report, {
      // 先把服务登记按归属整体切断，不逐条 await 让一半登记仍然对外可用。随后、提供者自己的清理之前：挂在它上面的
      // 跟随者就地交接（已被定下要关的也驱动），落定后提供者才清理。切断项与头一遍交接驱动在同一次 gather 里做：
      // 切断项执行期间引出的服务变更（撤回的回调里发布、撤回了服务或改了偏好）排到这一遍驱动完才送，本激活的原语与
      // 归属表条目一并撤掉、挂在它条目上的跟随都驱动过之后，下游才收敛。分成两次的话，切断项引出的那次变更先送：
      // 挂在本激活条目上的一条跟随就此清理，它的清理引出的跟随抢在同一批别的跟随被驱动之前挂上。
      // 切断项不引出服务变更时与分成两次相同：前一次没有要送的，各回调的先后不变
      cut: (cuts): Promise<unknown> | undefined => {
        const removed = runtime.services.unregisterByOwner(owner);
        const settling = activation.handover(this.#gather, cuts);
        for (const name of removed) runtime.serviceChanged(name);
        return settling;
      },
      afterCleanup: () => {
        this.owners.delete(owner);
        this.order.finish(activation);
        closed?.();
      },
    });
    const activation = new Activation(id, owner, resources, seat, progressed);
    this.owners.set(owner, activation);
    return activation;
  }

  bind<U extends Uses>(activation: Activation, uses: U): BoundOf<U> {
    return this.assemble(activation, dependencies(uses)) as BoundOf<U>;
  }

  /** 按解析好的各项依赖装配：插件激活用取定的定义里的那一份（见 DefinitionSpec.deps），不回到声明表上再解析 */
  assemble(activation: Activation, deps: readonly Dependency[]): Record<string, unknown> {
    const binding = {
      id: activation.id,
      owner: activation.owner,
      seat: activation.seat,
      resources: activation.resources,
      services: this.runtime.services,
      watchServices: this.runtime.watchServices,
      // 容器里的条目都出自仍在册的激活（撤回先于除名）
      retainBinding: (owner: symbol, pump: () => void) => this.owners.get(owner)!.retain(activation, pump),
    };
    const caps: Record<string, unknown> = {};
    for (const { key, descriptor, required } of deps) caps[key] = createSelection(binding, descriptor, required);
    return caps;
  }
}
