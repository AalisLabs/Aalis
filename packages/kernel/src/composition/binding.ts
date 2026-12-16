import type { KernelFailureCode } from '../types/failure.js';

import type { ServiceContainer, ServiceEntry } from '../primitives/services.js';

import type { Resources } from '../resources/resources.js';

import type { BindingPort, FollowCleanup, Registrar, ServiceDescriptor, ServiceSelection } from './descriptors.js';
import type { Caller, ServiceRuntime } from './runtime.js';

// 只认本次激活 required 依赖的 use 目标抛出的不可用错误，转发到这个目标的句柄都算；optional、list() 条目与
// follow 交出的句柄是别的目标，动态查询拿到的是原始实例，都不按「required 依赖不可用」处理，不会因此自动重试。
class ServiceUnavailableError extends Error {
  override name = 'ServiceUnavailableError';
  readonly code: KernelFailureCode = 'service-unavailable';
  readonly service: string;
  /** 钉住的那一家，use 的目标缺席时 undefined */
  readonly provider: string | undefined;
  readonly #origin: { resources: Resources; name: string } | undefined;

  /** at 同 createTarget：钉住的目标失效时同一个 id 可能已有新登记，报的是钉住的那条失效 */
  constructor(scope: BindingScope, name: string, required: boolean, at: ServiceEntry | undefined) {
    const reason = at
      ? `钉住的 "${at.contextId}" 那条登记已失效，同一个 id 的现有登记要重新取句柄`
      : '声明的依赖当前没有提供者';
    super(`服务 "${name}" 不可用（"${scope.id}" ${reason}）`);
    this.service = name;
    this.provider = at?.contextId;
    this.#origin = required ? { resources: scope.resources, name } : undefined;
  }

  static missingIn(error: unknown, resources: Resources): string | undefined {
    // 只认私有字段：品牌检查不经代理的陷阱，读原型就抛错的对象也照常判定为不是
    const origin = typeof error === 'object' && error !== null && #origin in error ? error.#origin : undefined;
    return origin?.resources === resources ? origin.name : undefined;
  }
}

/**
 * 初始化失败归因：本次激活 required 依赖的 use 句柄抛出的不可用错误，返回所缺的服务名；其余错误返回 undefined。
 * 错误记着抛出它的那次激活：重抛上一次激活留下的错误，不会让这一次回到等待。
 * @internal
 */
export const missingRequiredService = ServiceUnavailableError.missingIn;

/** 绑定只需要资源记录与服务读取，不持有整个激活或插件管理器。 */
interface BindingScope extends Caller {
  readonly services: Pick<ServiceContainer, 'ranked'>;
  readonly watchServices: ServiceRuntime['watchServices'];
  /** 登记跟随边：挂上的那一条归 owner 提供；提供者开始关时经 pump 就地驱动交接；释放时带上撤回的落定 */
  retainBinding(owner: symbol, pump: () => void): (settling?: Promise<void>) => void;
}

/**
 * 活句柄：每次访问成员都经 resolve 取当前实例，缺席时 resolve 同步抛错。then、symbol 键、toJSON 不转发：
 * `await` 句柄不会把它当成 thenable，打印与序列化不触发解析。取到的方法在调用时才再解析，以真实实例作 this 调用，
 * 用 # 私有字段的提供者才不会出错；属性在读取时解析。目标取 resolve 本身（一个函数），提供者是函数时句柄可直接调用。
 * 以句柄为原型的对象上给它自己还没有的成员赋值，值落在那个对象自己身上，建出的属性与普通赋值建的相同：不接的话赋值
 * 沿原型链问到目标函数，函数自带的 name、length、caller、arguments 会挡住同名的赋值。
 */
function forward<P>(resolve: () => P): P {
  return new Proxy(resolve, {
    get(_, key) {
      if (typeof key === 'symbol' || key === 'then' || key === 'toJSON') return undefined;
      const value = (resolve() as Record<string, unknown>)[key];
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const self = resolve() as Record<string, (...args: unknown[]) => unknown>;
        return Reflect.apply(self[key], self, args);
      };
    },
    set: (_, key, value, receiver) =>
      Reflect.defineProperty(receiver, key, { value, writable: true, enumerable: true, configurable: true }),
    apply: (_, __, args) => Reflect.apply(resolve() as (...args: unknown[]) => unknown, undefined, args),
  }) as P;
}

/**
 * 为一次激活造某个服务的选择层（caps.xxx）
 * @internal
 */
export function createSelection<P, B>(
  scope: BindingScope,
  descriptor: ServiceDescriptor<P, B>,
  required: boolean,
): ServiceSelection<B> {
  const selected = createTarget(scope, descriptor, required);
  // list() 条目的句柄钉在那一条登记：撤回之前访问转发给它，撤回之后经它转发的访问抛错；已撤回的在下次 list() 时作废
  const listed = new Map<ServiceEntry, ReturnType<typeof createTarget<P, B>>>();
  // follow 交给 attach 的句柄钉在挂上的这一条登记：同 id 换了新实例也打不到新的；这次挂载的清理落定之前一直可用
  const pin = (entry: ServiceEntry, attach: (handle: B) => FollowCleanup): (() => unknown) => {
    const pinned = createTarget(scope, descriptor, false, entry);
    let ret: FollowCleanup;
    try {
      ret = attach(pinned.business);
    } catch (err) {
      pinned.retire();
      throw err;
    }
    return () => {
      // 清理经 withdraw 执行：抛错与拒绝在那里记下，是不是异步也只在那里判。交回了落定的（不拒绝），等它落定再作废句柄；
      // 没交回的（同步做完、抛错、没有清理）当场作废
      const settled = typeof ret === 'function' ? scope.resources.withdraw(ret, descriptor.name) : undefined;
      if (settled) return settled.then(pinned.retire);
      pinned.retire();
    };
  };
  return {
    list: () => {
      // 钉住的那一条已撤回的在这里作废。先让它名下的跟随者逐个收敛，与它自己收到这次变更时做的相同：这一次读可以
      // 早于那次通知送到它（别的跟随的清理里读的）。途中本激活被定下要关的停在这里，还挂着的登记留到它自己关的时候撤，
      // 这一条也不作废；读之前就被定下的同样一条不动。没被定下时与直接作废清掉的相同：已撤回的条目上应挂的本来就是
      // 「没有」，收敛摘下的正是作废要摘的那些、先后相同，随后的作废只剩退订与撤掉切断项
      for (const [entry, gone] of listed) {
        if (!entry.withdrawn) continue;
        gone.converge();
        if (scope.resources.disposed) break;
        listed.delete(entry);
        gone.retire();
      }
      // 清退之后才取次序：作废跑的是外来的撤回回调，里面改了偏好、发布或撤回了条目的，交回的是此刻排出来的
      return scope.services.ranked(descriptor.name, scope.id).map((entry, i) => ({
        id: entry.contextId,
        label: entry.label,
        priority: entry.priority,
        selected: i === 0,
        get use() {
          if (!listed.has(entry)) listed.set(entry, createTarget(scope, descriptor, false, entry, true));
          return listed.get(entry)!.business;
        },
      }));
    },
    use: selected.business,
    get present() {
      return selected.current() !== undefined;
    },
    follow: attach => selected.follow(entry => pin(entry, attach), false),
    watch: fn => scope.resources.watch(descriptor.name, poke => scope.watchServices(poke, descriptor.name), fn),
  };
}

/**
 * 一个目标：`use` 的是本插件选中的那一家（at 为 undefined），钉住的是那一条登记本身（at 为登记：follow 的 retire 之前
 * 一直是它，list() 的另要它还没撤回，即 listed）。交出此刻对应的那一条（current）、跟随它的入口（follow，overlap 见
 * Follower）、bind 给它的业务句柄（business），以及作废（retire：钉住的目标失效，名下的跟随者收尾并退订，bind 经资源口
 * 登记的切断项一并撤掉）
 */
function createTarget<P, B>(
  scope: BindingScope,
  descriptor: ServiceDescriptor<P, B>,
  required: boolean,
  at?: ServiceEntry,
  listed = false,
) {
  const { name } = descriptor;

  let retired = false;
  const ranked = (): readonly ServiceEntry[] => scope.services.ranked(name, scope.id);
  // 两种目标各一个函数，不写成一个函数里先判 at：业务句柄的每次调用都经这里，后一种写法实测每次调用慢约 7%
  const current: () => ServiceEntry | undefined =
    at === undefined ? () => ranked()[0] : () => (retired || (listed && at.withdrawn) ? undefined : at);
  const instance = (): P => {
    const entry = current();
    if (!entry) throw new ServiceUnavailableError(scope, name, required, at);
    return entry.instance as P;
  };
  /** 这一条还收不收登记：`use` 的目标看它是否还在名下（落选了、没撤回的照样在），钉住的目标看它是否已失效 */
  const live = (entry: ServiceEntry): boolean => (at === undefined ? !entry.withdrawn : current() === entry);

  // 一个目标一条提供者订阅；每个跟随者自己一台小状态机
  interface Follower {
    attach(entry: ServiceEntry): () => unknown;
    /** 归属表走的内部路径：换人不等旧撤回落定，立即挂新的；它的清理逐条自行记录 */
    overlap: boolean;
    /** 挂着的这一次：挂在哪一条上、attach 交回的清理、跟随边的释放（挂上时登记，这次挂载的撤回落定后释放） */
    attached?: { entry: ServiceEntry; cleanup?: () => unknown; releaseEdge: (settling?: Promise<void>) => void };
    /** 一次收敛正在进行（含等旧清理的 Promise 落定）：期间重入的 pump 让步，由这一次收敛 */
    busy: boolean;
  }
  const followers = new Set<Follower>();
  let unwatch: (() => void) | undefined;
  /** 本目标经资源口登记的切断项的摘除：钉住的目标作废时撤掉，不留到激活关闭 */
  const owned = new Set<() => unknown>();

  const desired = (follower: Follower): ServiceEntry | undefined =>
    !followers.has(follower) || retired || scope.resources.disposed ? undefined : current();

  /**
   * 让一个跟随者向「当前应挂的那一条」收敛；任何状态变化后都调它。一圈做一步（清掉挂着的，或挂上应挂的），每圈现看应挂
   * 的是谁：清理与挂载的回调可以同步改偏好、退订或把本激活定下要关，下一圈按改过之后的走，刚拿到的清理器不会丢。
   * 写成循环、不调自己：回调里连着换多少次人，内核自己的调用栈都不涨。
   * 一个跟随者同一时刻只有一次收敛在做（busy）：清理与挂载的回调里重入的让步，它们同步改的选择由这一次的下一圈看到；
   * 旧清理交回 Promise、要等它落定才挂新的时，这一次停在这里、标记留着，落定之后接着做
   */
  const pump = (follower: Follower): void => {
    if (follower.busy) return;
    follower.busy = true;
    for (;;) {
      const next = desired(follower);
      const hung = follower.attached;
      if (hung?.entry === next) break;
      if (hung) {
        follower.attached = undefined;
        const settled = hung.cleanup && scope.resources.withdraw(hung.cleanup, name);
        // 落定（完成或被拒——被拒不代表资源已释放，只是不再等）之后释放跟随边；提供者清理之前等它
        hung.releaseEdge(settled);
        if (settled && !follower.overlap) {
          settled.then(() => {
            follower.busy = false;
            pump(follower);
          });
          return;
        }
      } else {
        // 没挂着、又与应挂的不同：应挂的一定有
        const entry = next!;
        follower.attached = { entry, releaseEdge: scope.retainBinding(entry.owner, () => pump(follower)) };
        try {
          follower.attached.cleanup = follower.attach(entry);
        } catch (err) {
          scope.resources.reporter.warn(`${name} 跟随回调抛错（订阅保持，等下次提供者变更）:`, err);
        }
      }
    }
    follower.busy = false;
  };

  // 选择可能变化时让全部跟随者收敛（pump 自己去重）。本激活被定下要关之后的服务变更不触发清理，由撤回段统一清理；
  // 逐个现看：前一个跟随者的清理里把本激活定下要关的，排在它后面的不再动
  const converge = (): void => {
    for (const follower of followers) if (!scope.resources.disposed) pump(follower);
  };

  const follow = (attach: Follower['attach'], overlap: boolean): (() => void) => {
    if (scope.resources.refuses(`${name} 的跟随`)) return () => {};
    const follower: Follower = { attach, overlap, busy: false };
    followers.add(follower);
    // 归属表的条目是本激活对外可见的能力，关闭时与原语在同一步里同步撤掉，不等下游交接
    if (overlap) owned.add(scope.resources.onCut(() => pump(follower)));
    if (!unwatch) {
      const off = scope.watchServices(converge, name);
      unwatch = scope.resources.trackWithdrawal(() => {
        off();
        for (const follower of followers) pump(follower);
      }, `watch:${name}`);
    }
    pump(follower);
    return () => {
      if (followers.delete(follower)) pump(follower);
    };
  };

  const port: BindingPort<P> = {
    id: scope.id,
    identity: scope.owner,
    seat: scope.seat,
    get present() {
      return current() !== undefined;
    },
    provider: forward(instance),
    registrar<Item>(options: {
      key(item: Item): string;
      register(provider: P, item: Item): () => unknown;
    }): Registrar<Item> {
      interface Entry {
        item: Item;
        off?: () => unknown;
        /** 这一项在途的撤回的落定；没有在途的为空 */
        settling?: Promise<void>;
      }
      const entries = new Map<string, Entry>();
      /** 这张表此刻挂在哪一条登记上；没挂着（没有提供者、换人换到一半）为空 */
      let on: ServiceEntry | undefined;
      /**
       * 这张表从上次挂上以来发起、还没落定的撤回：整表摘下时的、手动退订的、同键替换的都在内，从这一家摘下时一并交回，
       * 提供者关闭等的就是它们
       */
      const inflight = new Set<Promise<void>>();
      /**
       * 撤回一项在提供者上的登记，交回撤回的落定（同步撤完的不交回）。调外来的回调之前先把这次撤回记下，落定自删：记在这一项上，
       * 也记在该等它的那一家名下。回调里换了人、把本激活定下要关或再退订这一项的，看到的都是这一次在途的撤回，它仍算在那一家上。
       * 那一家缺省是这张表挂着的（记进表在途的撤回，表摘下时一并交回）；给了 at 的（见 attachOne）不进这张表，另记一条
       * 跟随边到 at 那一家，那一家关闭时等到它落定
       */
      const retract = (entry: Entry, off: () => unknown, key: string, at?: ServiceEntry): Promise<void> | undefined => {
        let finish!: () => void;
        const settling = new Promise<void>(resolve => {
          finish = resolve;
        });
        entry.settling = settling;
        if (at) scope.retainBinding(at.owner, () => {})(settling);
        else inflight.add(settling);
        const done = (): void => {
          inflight.delete(settling);
          if (entry.settling === settling) entry.settling = undefined;
          finish();
        };
        const settled = scope.resources.withdraw(off, `${name} "${key}"`);
        if (settled) void settled.then(done);
        else done();
        return settled && settling;
      };
      /** 摘下一项在提供者上的登记并撤回；已经摘下的（本激活开始关时摘的，之后跟随的清理又来退订）交回那一次撤回的落定 */
      const drop = (entry: Entry, key: string): Promise<void> | undefined => {
        const off = entry.off;
        if (!off) return entry.settling;
        entry.off = undefined;
        return retract(entry, off, key);
      };

      // 进门时 at 就是 on：add 传的是 on 本身；跟随回调刚写过它，回调执行期间 pump 不重入，没有别处改它。
      // at 已经撤回的不登：这张表还没跟过去（一次服务变更送到一半，或整表重挂途中前面某一项的回调里它撤回了），这一项先留在
      // 表里，表跟过去时同别的项一起登记到新的那一家。只是落选、还在场的照常登记：表随后整张换过去
      const attachOne = (at: ServiceEntry, entry: Entry, key: string): void => {
        if (entries.get(key) !== entry || entry.off !== undefined || scope.resources.disposed || !live(at)) return;
        const off = options.register(at.instance as P, entry.item);
        // register 也能替换当前键、切换提供者或关闭激活。回调返回时重新核验所有权，
        // 失效登记就地撤回；不得覆盖重入调用已接住的句柄
        // 没接住的这次撤回记在 at 那一家名下，不进这张表在途的撤回：回调里换了人的，表已从 at 上摘下，进了表就算到
        // 换过去的那一家上（撤回的回调里再换人时，连那一家摘下时交回的撤回里也有它）
        if (entries.get(key) === entry && on === at && !scope.resources.disposed && !entry.off) entry.off = off;
        else retract(entry, off, key, at);
      };

      // 归属表创建即跟随：同一个资源口上多张归属表的重挂次序 = 创建次序（如分组先于工具），不取决于谁先被登记。
      // 归属表换人时立即重挂（旧条目的撤回在后台落定、关闭会等）——走内部的 overlap 路径
      follow(entry => {
        on = entry;
        // 直接遍历表、不先拷一份：前面某一项的 register 回调里退订或同键替换掉的项不再走到；重入 add 加进来的项已由那次
        // add 当场登记（或当场认出登不得），走到它时 attachOne 跳过
        for (const [key, item] of entries) {
          try {
            attachOne(entry, item, key);
          } catch (err) {
            // 单条失败不拖垮同批：当前条目留在归属表里，下次提供者变更时重试
            scope.resources.reporter.warn(`${name} 登记 "${key}" 失败（保留待重试）:`, err);
          }
        }
        return () => {
          on = undefined;
          for (const [key, item] of entries) drop(item, key);
          // 交回聚合 Promise 只为让跟随边留到这一家上的撤回全部落定（撤回的回调里又退订、同键替换出来的也在内）；
          // 拒绝已各自接住
          const pending = [...inflight];
          inflight.clear();
          return pending.length === 0 ? undefined : Promise.all(pending);
        };
      }, true);

      return {
        add(item: Item) {
          const key = options.key(item);
          if (scope.resources.refuses(`${name} 登记 "${key}"`)) return () => {};
          const previous = entries.get(key);
          const entry: Entry = { item };
          // 先占位再执行任何用户回调：旧 off 或新 register 的重入替换都必须成为最新条目。挪到末尾：换提供者时按登记到达的
          // 先后补登记，与在场时新提供者上的次序相同
          entries.delete(key);
          entries.set(key, entry);
          if (previous) drop(previous, key);
          const remove = (): Promise<void> | undefined => {
            if (entries.get(key) !== entry) return entry.settling;
            entries.delete(key);
            return drop(entry, key);
          };
          // 这张表正挂在选中的那一条上就当场登记；register 抛错原样抛给调用方，归属表里不留半条——同键替换失败时
          // 旧登记已撤，旧条目一并移出归属表，不会在下次换提供者时复活。register 里换了人再抛错的，
          // 这一条已补登到新提供者上，调用方拿不到退订，照退订撤掉
          if (on) {
            try {
              attachOne(on, entry, key);
            } catch (err) {
              remove();
              throw err;
            }
          }
          return remove;
        },
      };
    },
  };
  const retire = (): void => {
    retired = true;
    unwatch?.();
    for (const remove of owned) remove();
  };
  // bind 是外来代码：它抛错时这个目标只建到一半，没有人拿得到它，bind 已经经资源口建的跟随与登记当场撤掉
  let business: B;
  try {
    business = descriptor.bind(port);
  } catch (err) {
    retire();
    throw err;
  }
  return { current, follow, business, retire, converge };
}
