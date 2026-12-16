import type { Resources } from '../resources/resources.js';

/** 一条跟随边：别的激活的一次托管绑定挂在本激活提供的服务上 */
interface Edge {
  /** 挂上来的那一方 */
  readonly follower: Activation;
  /** 让该跟随者向它的目标收敛 */
  readonly pump: () => void;
  /** 撤回已发起、尚未落定 */
  settling?: Promise<void>;
}

/** 一起开始关的一组激活：通常只有一个；沿 required 互相等的几个合成一组（见 ClosingOrder） */
export interface ClosingGroup {
  readonly members: readonly Activation[];
  /** 这一组还要等这些激活关完才开始关 */
  readonly awaiting: Set<Activation>;
}

/** 内部激活记录：身份、资源寿命、required 的服务与关闭的进度。不提供服务等能力门面。 */
export class Activation {
  readonly id: string;
  readonly owner: symbol;
  /** 登记的位次：根激活是空串，插件激活是它的 id（见 ServiceEntry.seat） */
  readonly seat: string;
  readonly resources: Resources;
  /** 声明为 required 的服务名，插件激活建好时记下（见 activatePlugin）。根的不记：它等全部插件激活关完才开始关，不让插件等它 */
  readonly required = new Set<string>();
  /** 初始化已经成功返回（根激活没有初始化，建好就是）。还不是就被定下要关的，取消信号在定下时断开 */
  ready = false;
  /** 被定下要关、还没开始关时所在的组；开始关时清掉 */
  group?: ClosingGroup;
  /** 在等本激活关完的各组 */
  readonly awaited = new Set<ClosingGroup>();
  /** 让 {@link closed} 落定 */
  settle!: () => void;
  /** 关完时落定（见 ClosingOrder.finish）。有没有被定下要关看 resources.disposed */
  readonly closed = new Promise<void>(resolve => {
    this.settle = resolve;
  });
  /** 挂在本激活所提供服务上的边：开始关时据此让它们交接 */
  readonly #inbound = new Set<Edge>();
  /** 被定下要关之后边少了一条时调用：开始关之后在等的就是这些边（见 {@link waitingFor}）。插件激活的由插件管理器给，根激活没有 */
  readonly progressed?: () => void;

  constructor(id: string, owner: symbol, resources: Resources, seat: string, progressed?: () => void) {
    this.id = id;
    this.owner = owner;
    this.seat = seat;
    this.resources = resources;
    this.progressed = progressed;
  }

  /** 登记一条挂在本激活服务上的跟随边；释放时带上撤回的落定，边留到落定为止 */
  retain(follower: Activation, pump: () => void): (settling?: Promise<void>) => void {
    const edge: Edge = { follower, pump };
    this.#inbound.add(edge);
    const drop = (): void => {
      this.#inbound.delete(edge);
      if (this.resources.disposed) this.progressed?.();
    };
    // 每次挂载只释放一次（binding 取出 releaseEdge 即清空）
    return settling => {
      if (!settling) return drop();
      edge.settling = settling;
      settling.then(drop);
    };
  }

  /**
   * 本激活的服务已下线，就地驱动仍挂在上面的别的激活的跟随者交接，返回交接落定。逐个驱动、一并等，慢跟随者不阻塞别人。
   * 已被定下要关的跟随者照样驱动：它此刻应挂的是「没有」，驱动只清掉挂在本激活上的这一条，不会挂到别家。
   * 它自己什么时候开始关与本激活无关（可选依赖、互相等的几个），等它来收就晚了。
   * 本激活挂在自己服务上的边（跟随自己的服务、在自己的服务上经 registrar 登记）不在这里驱动，也不在这里等：它们是本激活
   * 自己的跟随与登记，跟随在撤回链里清理（初始化落定、交接落定之后），登记在切断时撤回，异步的部分都记在本激活进行中的
   * 工作里、撤回段结束前等。在这里等的话，它的落定要靠撤回链里的清理才来的，就与自己互等。
   *
   * 全部驱动完再收在落定的边，落定之后再来一遍，到没有在落定的边为止：follow 交出的句柄钉在本激活的条目上，经它挂的
   * 登记（跟随方没被定下要关的）要到那次跟随的清理落定才撤，这时才带上落定；先驱动哪一条不影响收到哪些。没有在落定的边时与只走一遍相同。
   * 直接遍历边的集合、不先拷一份：前一条边的交接里已经释放掉的边（那个跟随者换到了别家）不再驱动，它的 pump 管的是
   * 跟随者此刻挂着的那一条，那一条已不在本激活上。
   *
   * 每一遍的驱动放在 gather 里做（见 ActivationHost）：跟随的清理是外来代码，里面再发布、撤回服务的，引出的通知排到
   * 这一遍驱动完才送，不嵌在清理里。cuts 是本激活的切断项，只在头一遍给：先执行它，与这一遍的驱动同在一次 gather 里。
   */
  handover(gather: (run: () => void) => void, cuts?: () => void): Promise<unknown> | undefined {
    gather(() => {
      cuts?.();
      for (const edge of this.#inbound) if (!edge.settling && edge.follower !== this) edge.pump();
    });
    const pending: Promise<void>[] = [];
    for (const edge of this.#inbound) if (edge.settling && edge.follower !== this) pending.push(edge.settling);
    return pending.length === 0 ? undefined : Promise.all(pending).then(() => this.handover(gather));
  }

  /**
   * 被定下要关之后还在等的别的激活：还没开始关时，是它那一组等着关完的；开始关之后，是挂在它服务上、跟随还没摘完的
   * （它跟随自己服务的那一条是它自己这一边的撤回，不算）。空的就是在等它自己的初始化、撤回或清理
   */
  get waitingFor(): string[] {
    const others = this.group
      ? [...this.group.awaiting]
      : [...this.#inbound].map(edge => edge.follower).filter(follower => follower !== this);
    return [...new Set(others.map(other => other.id))];
  }
}
