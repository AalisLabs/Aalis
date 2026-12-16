// ============================================================
// reference-model.ts — 插件生命周期的参照模型
//
// 不管性能、只照规则算两件事：登记了哪些插件、发起过哪些管理动作之后，各个插件此刻可能显示成哪几种样子（ReferenceModel）；
// 一串生命周期事件是不是规则允许的一种执行（checkOrder）。test/kernel/reference-model.test.ts 让真内核与它跑同一批场景，
// 两边对不上，就是内核与这里写的规则有一边不对。
//
// ReferenceModel 照的规则：
//   站得住    一次激活站得住，当且仅当它必需的每个服务都有一个在场的条目，并且发布那个条目的激活自己站得住。
//             条目从发布起算在场（发布它的激活还在初始化也算）；被拿下的激活不算站得住，模型里它连同它的条目当场离开
//             （见「拿下」）。按最小的那个解算：只靠自己发布的条目、或只靠互相提供撑着的不算。
//   激活条件  一条登记可以起一次激活，当且仅当：目标是启用，没有记着失败，同一个 id 没有活着的激活，没有在停机，
//             并且它必需的每个服务都有一个在场的条目。条件成立的各自起、同时初始化；条件成立期间什么时刻起不定，
//             也可能没赶上、条件又不成立了。
//   失败      初始化抛错（哪些插件会这样，调用方在 fails 里给出）：这次激活被拿下，登记记下失败（失败之前已被拿下的
//             不记）。记着失败的登记不会自己再起，直到有人对它做管理动作。
//   站不住    不再站得住的激活被拿下。卸载、停用、重载与初始化失败生效的那一步，连同这时站不住的一起拿下：
//             靠失败的那一个已发布的条目站着的，与它在同一步离开。
//   拿下      管理动作点到、初始化失败、站不住、停机，都会拿下一次激活。被拿下的激活留不下来：模型里它当场离开，
//             它什么时候开始关、什么时候关完、谁先关由 checkOrder 查。关完之前登记显示正在关，这里只算静下来之后的样子。
//   管理动作  登记、卸载、启用、停用、重载当场改掉目标，按发起的先后生效；前后脚发起的两个动作之间，在途的工作走了
//             多远不定。卸载、停用、重载拿下点到的激活，启用与登记不拿下谁；停用着的登记上，停用与重载不拿下谁。
//   换定义    重载可以给这条登记换上新定义（必需哪些、发布哪些都可以变），当场换到登记上，停用着的登记也换。被拿下的
//             那次激活到关完为止照它起来时的定义算，之后起的照新定义算。
//   停机      开始之后不再起新的激活，活着的激活全部拿下，它们的登记显示已关闭；停机前已被拿下的，照它的登记显示。
//
// 不管的：可选依赖、同名的几家里选中哪一家、跟随与通知、登记的归属与撤回、同一个 id 卸载之后再登记、
// 提供者不关闭而自己撤回条目、初始化里必需的服务不可用而回到等待、几条登记的激活条件都成立时谁先激活、宿主根使用插件的服务。
//
// 做法：把规则写成一台走法不定的小步状态机，从上次静下来时的每一种局面出发，穷举这一批管理动作与在途工作之间所有允许的
// 先后，收集静下来（或停机做完）时的全部局面。局面数随同时在途的插件个数指数增长，只适合小场景。
// ============================================================

/** 一个插件：必需哪些服务、初始化里发布哪些服务、初始化最后是否失败（失败之前发布的条目同样在场） */
export interface ModelPlugin {
  id: string;
  requires: string[];
  publishes: string[];
  fails: boolean;
}

/**
 * 还登记着的一条登记，连同它显示的状态：pending 目标是启用、没有活着的激活，active 有一次活着、没被拿下的激活，
 * disabled 目标是停用，error 记着失败，disposed 被停机关掉。plugin 是登记上现在的定义：活着的激活就是照它起来的
 * （换定义的那一步把活着的激活拿下）
 */
interface Registration {
  id: string;
  state: 'pending' | 'active' | 'disabled' | 'error' | 'disposed';
  plugin: ModelPlugin;
}

/** 一种局面；done 是这一批动作里已经生效了几个 */
interface World {
  done: number;
  stopping: boolean;
  regs: Registration[];
}

type Action =
  | { op: 'register'; plugins: ModelPlugin[] }
  | { op: 'unload' | 'enable' | 'disable'; id: string }
  | { op: 'reload'; id: string; plugin?: ModelPlugin }
  | { op: 'stop' };

export class ReferenceModel {
  /** 上次静下来之后发起的动作 */
  #batch: Action[] = [];
  #worlds: World[] = [{ done: 0, stopping: false, regs: [] }];

  /** 登记一批，目标都是启用。每个 id 只登记一次 */
  register(plugins: ModelPlugin[]): void {
    this.#batch.push({ op: 'register', plugins });
  }

  unload(id: string): void {
    this.#batch.push({ op: 'unload', id });
  }

  enable(id: string): void {
    this.#batch.push({ op: 'enable', id });
  }

  disable(id: string): void {
    this.#batch.push({ op: 'disable', id });
  }

  /** 原样重启与换定义都是它；plugin 是要换上的新定义（id 与登记的相同） */
  reload(id: string, plugin?: ModelPlugin): void {
    this.#batch.push({ op: 'reload', id, plugin });
  }

  /** 调用方告诉模型：到这一刻没有在途的工作了 */
  settle(): void {
    this.#worlds = explore(this.#worlds, this.#batch);
    this.#batch = [];
  }

  /** 停机开始，并且已经做完。之后不再发起动作 */
  stop(): void {
    this.#batch.push({ op: 'stop' });
    this.settle();
  }

  /**
   * 此刻可能的每一种样子：还登记着的插件按登记先后各显示什么，写成 `p0=active,p1=pending`。只在 settle() 或 stop() 之后读
   */
  possible(): string[] {
    return this.#worlds.map(shown);
  }

  /** 调用方看到的是 possible() 里的这一种：别的局面不再往下带 */
  observe(line: string): void {
    this.#worlds = this.#worlds.filter(w => shown(w) === line);
  }
}

/** 一种局面显示成什么样子 */
function shown(w: World): string {
  return w.regs.map(reg => `${reg.id}=${reg.state}`).join(',');
}

/** 有一次活着、没被拿下的激活的登记 */
function active(w: World): Registration[] {
  return w.regs.filter(reg => reg.state === 'active');
}

const definitionOf = (reg: Registration): ModelPlugin => reg.plugin;

/** 站不住的激活被拿下，登记回到 pending */
function retire(w: World): void {
  const still = standing(active(w), definitionOf);
  for (const reg of active(w)) if (!still.has(reg)) reg.state = 'pending';
}

/** 从这些局面出发，这一批动作全部生效、在途的工作全部走完时可能停在的每一种局面 */
function explore(worlds: World[], batch: Action[]): World[] {
  const seen = new Set<string>();
  const ends: World[] = [];
  const stack = worlds.map(w => ({ ...w, done: 0 }));
  for (let w = stack.pop(); w; w = stack.pop()) {
    // 同一种局面只走一遍
    const key = JSON.stringify(w);
    if (seen.has(key)) continue;
    seen.add(key);
    const next = successors(w, batch);
    if (next.length === 0) ends.push(w);
    else stack.push(...next);
  }
  return ends;
}

/** 从局面 w 走一小步能到的每一种局面 */
function successors(w: World, batch: Action[]): World[] {
  const out: World[] = [];
  const step = (change: (next: World) => void): void => {
    const next: World = { ...w, regs: w.regs.map(reg => ({ ...reg })) };
    change(next);
    out.push(next);
  };
  const acts = active(w);

  // 下一个管理动作生效。它之前在途的工作可能走了任意多步
  if (w.done < batch.length) {
    step(next => {
      issue(next, batch[w.done]);
      next.done += 1;
    });
  }

  // 激活条件成立的登记起一次激活，放在它发布的那一刻：发布之前别人看不到它的条目。不会失败的把成功返回也并进这一步：
  // 发布之后到返回，别人看到的没有差别。所以活着的激活里，还在初始化的只有注定失败的
  w.regs.forEach((reg, at) => {
    const open = reg.state === 'pending' && !w.stopping && supplied(reg.plugin.requires, acts, definitionOf);
    if (open)
      step(next => {
        next.regs[at].state = 'active';
      });
  });

  // 注定失败的初始化各自落定：这次激活连同靠它的条目站着的一起被拿下，登记记下失败
  for (const { id } of acts.filter(act => act.plugin.fails))
    step(next => {
      next.regs.find(reg => reg.id === id)!.state = 'error';
      retire(next);
    });
  return out;
}

/** 一个管理动作或停机生效：当场改目标，拿下要拿下的激活。id 没有登记着的管理动作什么都不做 */
function issue(w: World, action: Action): void {
  if (action.op === 'stop') {
    w.stopping = true;
    // 还活着的激活由停机拿下，它们的登记从此显示已关闭
    for (const reg of w.regs) if (reg.state === 'active') reg.state = 'disposed';
    return;
  }
  if (action.op === 'register') {
    for (const plugin of action.plugins) w.regs.push({ id: plugin.id, state: 'pending', plugin });
    return;
  }
  const reg = w.regs.find(x => x.id === action.id);
  if (!reg) return;
  // 启用清掉停用与记着的失败，不拿下谁
  if (action.op === 'enable') {
    if (reg.state === 'disabled' || reg.state === 'error') reg.state = 'pending';
    return;
  }
  // 新定义当场换到登记上，停用着的也换
  if (action.op === 'reload' && action.plugin) reg.plugin = action.plugin;
  // 停用着的登记上，停用与重载不拿下谁
  if (reg.state === 'disabled' && action.op !== 'unload') return;
  // 卸载、停用、重载拿下点到的那一个，连同这时站不住的
  if (action.op === 'unload') w.regs.splice(w.regs.indexOf(reg), 1);
  else reg.state = action.op === 'disable' ? 'disabled' : 'pending';
  retire(w);
}

/** nodes 里站得住的，按最小解算。of 给出一个节点必需的服务与它已经发布的服务 */
function standing<T>(nodes: T[], of: (node: T) => { requires: string[]; publishes: string[] }): Set<T> {
  const live = new Set<T>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const node of nodes) {
      if (live.has(node) || !supplied(of(node).requires, live, of)) continue;
      live.add(node);
      grew = true;
    }
  }
  return live;
}

/** 这些服务是不是各有一个条目，发布它的在 providers 里 */
function supplied<T>(requires: string[], providers: Iterable<T>, of: (node: T) => { publishes: string[] }): boolean {
  return requires.every(service => [...providers].some(node => of(node).publishes.includes(service)));
}

/** 一次激活开始初始化、发布了它的条目、初始化落定、开始关（它对外的登记撤回的那一刻）、关完（清理做完） */
export type ActivationStep = 'begin' | 'publish' | 'end' | 'closing' | 'closed';

export type LifecycleEvent =
  | { kind: ActivationStep; id: string }
  /** 有人对这个插件发起了管理动作；takes 说这个动作要拿下它的激活（卸载、停用、重载） */
  | { kind: 'manage'; id: string; takes: boolean }
  /** 这条登记换上了新定义：之后开始的激活照它算，已经活着的照各自起来时的那一份算 */
  | { kind: 'redefine'; plugin: ModelPlugin }
  /**
   * 这几个插件的激活被拿下了，是同一次看到的：failed 里的是初始化失败的（登记记下失败），ids 是其余的。紧跟在一个要拿下
   * 激活的管理动作后面的那一次，是那个动作造成的
   */
  | { kind: 'down'; ids: string[]; failed: string[] }
  /** 停机开始：还没被拿下的激活都由停机拿下，是同一批 */
  | { kind: 'stop' }
  | { kind: 'stopped' };

/**
 * 判一串按发生先后排好的事件是不是规则允许的一种执行，返回违反的各项（`<哪一句> <第几个事件> <说明>`）。在场与站得住
 * 照上面的定义，只在没被拿下的激活里算：
 *   各只一次        一次激活的发布、初始化落定、开始关、关完各只发生一次，都在它活着的时候，开始关在关完之前；
 *   落定时已发布    一次激活的初始化不抛错、落定时没被拿下，它要发布的在落定之前已被收下；
 *   起步有依赖      一次激活开始初始化的时候，它必需的每个服务都有一个在场的条目；
 *   不无故拿下      一批被拿下的激活里，除了卸载、停用或重载点到的那一个与初始化失败的，都是去掉它们之后站不住的；
 *   拿下要带全      卸载、停用或重载点到的插件在跑，这个动作就当场拿下它；一批被拿下之后，没被拿下的激活都站得住；
 *   失败不自起      一次激活初始化失败之后，有人对这个插件发起了管理动作，它才会再开始初始化；
 *   使用方先关完    一次激活开始关的那一刻，必需它所发布的服务、已经被拿下的别的激活都已经关完（不论谁先被拿下）；
 *   一组一起等      一次激活开始关的那一刻，必需同组别的成员所发布的服务、已经被拿下、不在这一组里的激活都已经关完；
 *   一组一起开始    同一组的几个开始关时的微任务计数相同；
 *   拿下才关        一次激活开始关的时候已经被拿下；
 *   落定后才关完    一次激活的初始化落定之后，它才关完（开始关不等初始化落定）；
 *   至多一次        同一个 id 至多一次激活活着；
 *   停机之后        停机开始之后不再有初始化开始，停机返回时没有活着的激活；
 *   不白等          一次激活被拿下之后，从没有要等的那一刻（它被拿下，或必需它所发布的服务、已被拿下的别的激活里最后一个
 *                   关完；成环的几个合起来算）到开始关，不超过 prompt 个微任务：别的激活关得再慢也不拖住它。
 * 每个事件带着它发生时的微任务计数 tick，由调用方数；它没在数的那一段里各事件计数相同，那一段查不出白等，也查不出
 * 不在同一个同步段里开始关，两者都不会误报。
 * prompt 由调用方给：比内核从没有要等的到开始关自己要绕的微任务多，比场景里一次慢的初始化或清理少。
 * 成环：一批激活被拿下的那一刻，在被拿下、还没开始关的激活里，沿「必需对方已发布的服务」互相够得着的两个。一次激活连同与它
 * 成环的各个是一组：组里彼此之间不讲「使用方先关完」，一起开始关的那个同步段里谁先谁后都行。
 * 同一次看到不止一个初始化失败的：它们各是一批，谁靠谁、谁在哪一批从外面分不出来。合起来查「不无故拿下」「拿下要带全」
 * 结果不变（逐批拿下站不住的，与一次去掉这几个再拿下站不住的，留下的是同一些）；「使用方先关完」「一组一起等」只看开始关
 * 的那一刻谁已被拿下、谁与谁成环，与它们各在哪一批无关，照常查。
 * 没收的一种：一次激活或一组开始关的那个同步段里（取消信号的监听里）才被拿下的使用方，规则不把它排在前面；事件里分不出
 * 同一个同步段里「被拿下」与「开始关」谁先，「使用方先关完」「一组一起等」会把它报成违反。调用方的场景不在那里发起管理动作。
 */
export function checkOrder(
  plugins: ModelPlugin[],
  events: Array<LifecycleEvent & { tick: number }>,
  prompt: number,
): string[] {
  const defs = new Map(plugins.map(plugin => [plugin.id, plugin]));

  interface Alive {
    id: string;
    /** 它起来时登记上的定义 */
    plugin: ModelPlugin;
    /** 发布了 */
    pub: boolean;
    /** 初始化落定了 */
    ended: boolean;
    /** 开始关时的微任务计数：它的条目从这一刻起不在；还没开始关的没有 */
    begun?: number;
    /** 已被拿下 */
    down: boolean;
    /** 被拿下之后，从这个计数起没有要等的了 */
    free: number;
    /** 成环的另一方（见上面的说明） */
    knot: Set<Alive>;
  }
  const out: string[] = [];
  const alive: Alive[] = [];
  /** 记着失败、还没有人对它发起过管理动作的插件 */
  const erred = new Set<string>();
  /** 上一个事件是要拿下激活的管理动作时，它点到的插件 */
  let target: string | undefined;
  let stopping = false;

  const published = (a: Alive): string[] => (a.pub && a.begun === undefined ? a.plugin.publishes : []);
  const needs = (x: Alive, y: Alive): boolean =>
    x !== y && x.plugin.requires.some(service => published(y).includes(service));
  const find = (at: number, id: string, match: (a: Alive) => boolean): Alive | undefined => {
    const found = alive.find(a => a.id === id && match(a));
    if (!found) out.push(`各只一次 ${at} 这个事件对不上 ${id} 活着的激活`);
    return found;
  };
  const takeDown = (members: Alive[], tick: number): void => {
    for (const a of members) {
      a.down = true;
      a.free = tick;
    }
    // 被拿下、还没开始关的激活里互相够得着的，记成成环的一对
    const waiting = alive.filter(a => a.down && a.begun === undefined);
    const reach = new Map(waiting.map(from => [from, new Set<Alive>()]));
    for (const from of waiting) {
      const seen = reach.get(from)!;
      const stack = [from];
      for (let x = stack.pop(); x; x = stack.pop())
        for (const y of waiting)
          if (needs(x, y) && !seen.has(y)) {
            seen.add(y);
            stack.push(y);
          }
    }
    // 这一次才合进一组的：在这之前它等着同组的另一方，从这一刻起才没有要等的
    for (const a of waiting)
      for (const b of reach.get(a)!)
        if (b !== a && reach.get(b)!.has(a) && !a.knot.has(b)) {
          a.knot.add(b);
          a.free = tick;
        }
  };

  events.forEach((event, at) => {
    // 换定义紧跟在点到它的那个重载后面：那个动作拿下谁，照旧在下一个事件里查
    if (event.kind === 'redefine') {
      defs.set(event.plugin.id, event.plugin);
      return;
    }
    const by = target;
    target = undefined;
    const hit = alive.find(a => a.id === by && !a.down);
    if (hit && !(event.kind === 'down' && event.ids.includes(hit.id)))
      out.push(`拿下要带全 ${at} 管理动作点到的 ${hit.id} 在跑，却没有被当场拿下`);

    if (event.kind === 'begin') {
      if (stopping) out.push(`停机之后 ${at} 停机开始之后 ${event.id} 又开始初始化`);
      if (erred.has(event.id))
        out.push(`失败不自起 ${at} ${event.id} 记着失败、没有人对它发起过管理动作，却又开始初始化`);
      if (alive.some(a => a.id === event.id)) out.push(`至多一次 ${at} ${event.id} 开始新的激活时，它上一次激活还活着`);
      const plugin = defs.get(event.id)!;
      const lacks = plugin.requires.filter(service => !alive.some(a => !a.down && published(a).includes(service)));
      if (lacks.length > 0)
        out.push(`起步有依赖 ${at} ${event.id} 开始初始化时，它必需的 ${lacks.join('、')} 没有在场的条目`);
      alive.push({ id: event.id, plugin, pub: false, ended: false, down: false, free: 0, knot: new Set() });
    } else if (event.kind === 'publish') {
      const a = find(at, event.id, x => !x.pub);
      if (a?.down && a.plugin.publishes.length > 0)
        out.push(`拿下后不收发布 ${at} ${a.id} 被拿下之后，它的发布还被收下`);
      if (a) a.pub = true;
    } else if (event.kind === 'end') {
      const a = find(at, event.id, x => !x.ended);
      if (a && !a.down && !a.pub && !a.plugin.fails && a.plugin.publishes.length > 0)
        out.push(`落定时已发布 ${at} ${a.id} 的初始化不抛错、落定时没被拿下，它的发布却没被收下`);
      if (a) a.ended = true;
    } else if (event.kind === 'manage') {
      erred.delete(event.id);
      if (event.takes) target = event.id;
    } else if (event.kind === 'down') {
      for (const id of event.failed) {
        const a = find(at, id, x => !x.down);
        if (a?.plugin.fails === false) out.push(`失败有因 ${at} ${id} 的初始化不抛错，却被记成初始化失败`);
        else if (a && !a.ended) out.push(`失败在落定之后 ${at} ${id} 的初始化还没落定，却被记成初始化失败`);
        erred.add(id);
      }
      const members = alive.filter(a => !a.down && [...event.ids, ...event.failed].includes(a.id));
      // 去掉点到的那一个与初始化失败的之后，没被拿下的里站得住的那些：这一批里的都不该在其中，这一批之外的都该在其中
      const kept = alive.filter(a => !a.down && a.id !== by && !event.failed.includes(a.id));
      const stay = standing(kept, a => ({ requires: a.plugin.requires, publishes: published(a) }));
      for (const a of kept) {
        if (members.includes(a) && stay.has(a)) out.push(`不无故拿下 ${at} ${a.id} 站得住，却被拿下了`);
        if (!members.includes(a) && !stay.has(a)) out.push(`拿下要带全 ${at} ${a.id} 站不住，却没有一起被拿下`);
      }
      takeDown(members, event.tick);
    } else if (event.kind === 'stop') {
      stopping = true;
      takeDown(
        alive.filter(a => !a.down),
        event.tick,
      );
    } else if (event.kind === 'closing') {
      const a = find(at, event.id, x => x.begun === undefined);
      if (!a) return;
      if (!a.down) out.push(`拿下才关 ${at} ${a.id} 开始关时还没被拿下`);
      for (const other of alive)
        if (other.down && needs(other, a) && !a.knot.has(other))
          out.push(`使用方先关完 ${at} ${a.id} 开始关时 ${other.id} 还没关完，${other.id} 必需 ${a.id} 发布的服务`);
      for (const member of a.knot) {
        for (const other of alive)
          if (other.down && other !== a && !a.knot.has(other) && needs(other, member))
            out.push(
              `一组一起等 ${at} ${a.id} 开始关时 ${other.id} 还没关完，${other.id} 必需同组的 ${member.id} 发布的服务`,
            );
        if (member.begun !== undefined && member.begun !== event.tick)
          out.push(
            `一组一起开始 ${at} ${a.id} 与同组的 ${member.id} 不在同一个同步段里开始关：微任务计数 ${event.tick} 与 ${member.begun}`,
          );
      }
      if (event.tick - a.free > prompt)
        out.push(`不白等 ${at} ${a.id} 没有要等的了，过了 ${event.tick - a.free} 个微任务才开始关`);
      a.begun = event.tick;
    } else if (event.kind === 'closed') {
      const a = find(at, event.id, x => x.begun !== undefined);
      if (!a) return;
      if (!a.ended) out.push(`落定后才关完 ${at} ${a.id} 关完时它的初始化还没落定`);
      // 等它的提供者（连同与提供者成环的）从这一刻起少等一个
      for (const b of alive) if ([b, ...b.knot].some(k => needs(a, k))) b.free = event.tick;
      alive.splice(alive.indexOf(a), 1);
    } else {
      for (const a of alive) out.push(`停机之后 ${at} 停机返回时 ${a.id} 的激活还活着`);
    }
  });
  return out;
}
