// ============================================================
// closing.ts — 激活之间的关闭先后
//
// 一次激活被定下要关之后，等「required 它所发布的服务、自己也被定下要关、还没关完」的激活全部关完，才开始关：使用方清理时
// 它 required 的服务都还在。没有要等的立即开始，互不相干的同时关。只看 required；optional 的提供者不等使用方。
// 宿主的根等其余的激活全部关完，所以插件清理时根提供的服务都还在；根自己用的插件服务不让插件等它。
// 沿 required 互相等的几个合成一组：一起等组外的使用方，同一个同步段里一起开始关，彼此不排先后，记一条。
// 一次激活自己怎么关由 Resources 做（切断对外登记 → 等交接 → 撤回 → 清理），这里只定它什么时候开始。
// ============================================================

import type { ServiceContainer } from '../primitives/services.js';

import type { Report } from '../resources/report.js';

import type { Activation, ClosingGroup } from './activation.js';

export class ClosingOrder {
  /** 服务名 → required 它、被定下要关、还没关完的激活 */
  readonly #users = new Map<string, Set<Activation>>();
  readonly #services: ServiceContainer;
  readonly #owners: ReadonlyMap<symbol, Activation>;

  constructor(services: ServiceContainer, owners: ReadonlyMap<symbol, Activation>) {
    this.#services = services;
    this.#owners = owners;
  }

  /**
   * 把一批激活定下要关，已经定下的跳过。同步段里设关闭标记、记下谁等谁、断开其中初始化还没成功返回的取消信号；
   * 没有要等的在下一个微任务开始关。要关根激活时，其余在册的激活须已定下或同在这一批里。
   * report 报互相等的那几个，不是某一个实例的事、记在空串名下：记账途中调用，须是推迟交出的那一种（不当场执行宿主的代码）。
   */
  decide(batch: readonly Activation[], report: Report): void {
    const fresh = batch.filter(activation => !activation.resources.disposed);
    for (const activation of fresh) {
      activation.resources.markClosing();
      activation.group = { members: [activation], awaiting: new Set() };
      // 一个提供者与一个使用方都被定下时，由后记到的那一个记下「提供者等使用方」，同一批里也一样，所以每一对只记一次。
      // 等谁：required 它所发布服务的、已记下还没关完的；根另等其余在册的全部激活
      for (const name of this.#services.offered(activation.owner))
        for (const user of this.#users.get(name) ?? []) wait(activation.group, user);
      if (activation.seat === '') for (const other of this.#owners.values()) wait(activation.group, other);
      // 谁等它：把它记成使用方；它 required 的服务的提供者里，已记下还没开始关的都等它
      for (const name of activation.required) {
        this.#users.set(name, (this.#users.get(name) ?? new Set()).add(activation));
        for (const owner of this.#services.ownersOf(name)) {
          const waiting = this.#owners.get(owner)!.group;
          if (waiting) wait(waiting, activation);
        }
      }
    }
    for (const knot of knots(fresh.map(activation => activation.group!))) {
      const merged: ClosingGroup = { members: knot.flatMap(group => group.members), awaiting: new Set() };
      // 成员先指向新组，再把各旧组等的并过来：是不是同组看成员指着哪一组（见 wait）
      for (const member of merged.members) member.group = merged;
      for (const group of knot)
        for (const on of group.awaiting) {
          on.awaited.delete(group);
          wait(merged, on);
        }
      const ids = merged.members.map(member => member.id).join(', ');
      report('warn', '', `关闭先后：required 依赖互相等 [${ids}]，这几个一起开始关，各自清理时对方的服务已不在`);
    }
    // 监听器是外来代码，可能重入、再定下别的激活：放在账记完之后
    for (const activation of fresh) if (!activation.ready) activation.resources.abort();
    for (const activation of fresh) this.#advance(activation.group!);
  }

  /** activation 关完了：等它的各组少等一个，没有要等的开始关 */
  finish(activation: Activation): void {
    for (const name of activation.required) this.#users.get(name)!.delete(activation);
    for (const group of activation.awaited) {
      group.awaiting.delete(activation);
      this.#advance(group);
    }
    activation.settle();
  }

  /**
   * 没有要等的了就开始关。晚一个微任务：切断、撤回与清理都不在发起关闭的一方的栈上执行。到时再看一眼，两种情形不动：
   * 这中间又有 required 它的激活被定下要关（接着等）；成员已不指着这一组，即它已经开始关（同一组推进不止一次：合成一组的
   * 几个各推进了一次）或并进了更大的一组（由那一组开始）。排微任务之前先看的那一眼只为不空排：每个使用方关完都推进一次
   * 它 required 的各个提供者，多数时候提供者还有别的要等。一组的成员先全部记成已开始，再逐个关：关的时候执行的外来代码里
   * 再定下的使用方，看到的它们都已开始。
   */
  #advance(group: ClosingGroup): void {
    if (group.awaiting.size > 0) return;
    queueMicrotask(() => {
      if (group.awaiting.size > 0 || group.members[0].group !== group) return;
      for (const member of group.members) member.group = undefined;
      for (const member of group.members) void member.resources.close();
    });
  }
}

/** group 等 on 关完；on 就在这一组里的不算（看 on 指着哪一组，不把成员逐个比：一组可以很大） */
function wait(group: ClosingGroup, on: Activation): void {
  if (on.group === group) return;
  group.awaiting.add(on);
  on.awaited.add(group);
}

/**
 * 从 starts 沿「等谁」够得着的、还没开始关的各组里，互相够得着的几组（两组及以上）。
 * 按深度优先的先后给每一组编号，记它能绕回的最早一个；不用递归：依赖链可以很长。
 */
function knots(starts: readonly ClosingGroup[]): ClosingGroup[][] {
  const order = new Map<ClosingGroup, number>();
  /** 还没归到哪几组互相等的组 → 它能绕回的最早编号 */
  const earliest = new Map<ClosingGroup, number>();
  /** 还没归好的组，按编号先后 */
  const open: ClosingGroup[] = [];
  const found: ClosingGroup[][] = [];
  for (const start of starts) {
    if (order.has(start)) continue;
    const frames: Array<{ group: ClosingGroup; rest: Iterator<Activation> }> = [];
    const enter = (group: ClosingGroup): void => {
      order.set(group, order.size);
      earliest.set(group, order.get(group)!);
      open.push(group);
      frames.push({ group, rest: group.awaiting.values() });
    };
    enter(start);
    while (frames.length > 0) {
      const { group, rest } = frames[frames.length - 1];
      const next = rest.next();
      if (!next.done) {
        // 等的那个激活已经开始关的没有组，不再等谁；编过号、还没归好的组能绕回
        const to = next.value.group;
        if (to && !order.has(to)) enter(to);
        else if (to && earliest.has(to)) earliest.set(group, Math.min(earliest.get(group)!, order.get(to)!));
        continue;
      }
      frames.pop();
      const back = earliest.get(group)!;
      const from = frames[frames.length - 1]?.group;
      if (from) earliest.set(from, Math.min(earliest.get(from)!, back));
      if (back !== order.get(group)) continue;
      // 这一组绕不回更早的：它之后编号、还没归好的与它互相够得着
      const knot = open.splice(open.lastIndexOf(group));
      for (const member of knot) earliest.delete(member);
      if (knot.length > 1) found.push(knot);
    }
  }
  return found;
}
