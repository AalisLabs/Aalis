import {
  type BindingPort,
  definePlugin,
  defineService,
  Kernel,
  lifecycle,
  optional,
  type PluginManagerService,
  type PluginState,
  pluginsService,
  provide,
  type ServiceSelection,
  services,
  type Uses,
} from '../../packages/kernel/src/index.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { reportTo } from './report-to.js';

/** 带种子的伪随机数（mulberry32）：同一种子同一序列 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 由主种子与序号派生子流种子 */
function hash(seed: number, i: number): number {
  let h = Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(i + 1, 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  return (h ^ (h >>> 15)) >>> 0;
}

/** 同一个种子上的整数、概率与取项 */
export function stream(seed: number) {
  const next = mulberry32(seed);
  return {
    int: (n: number) => Math.floor(next() * n),
    chance: (p: number) => next() < p,
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)],
  };
}

/**
 * strict：清理都短、apply 都响应 abort、没有非管理撤回；
 * slow-withdraw：清理可以慢、apply 可以不理 abort（到点自己落定），另有插件自己撤回、重新发布登记
 */
export type Profile = 'strict' | 'slow-withdraw';
export interface Violation {
  inv: string;
  detail: string;
}
export const ACTIONS = ['register', 'unload', 'enable', 'disable', 'reload', 'redefine'] as const;
/** 被点到的插件在跑时，当场把它定下要关的管理动作 */
const TAKES: readonly string[] = ['unload', 'disable', 'reload', 'redefine'];
/** 快慢两档的分界（毫秒）：短的不到它的一半，慢的超过它 */
export const SLOW_MS = 40;
type Timing = 'sync' | 'short' | 'slow';
/** 每次发布一份新的实现；tag 指回发布它的那个实例 */
type Impl = { id: string; tag: string };
const RUNNING: readonly (PluginState | undefined)[] = ['active', 'activating'];

/** 一次挂载：某个跟随者挂在某个实例发布的服务上 */
interface Attachment {
  /** 跟随者 */
  follower: string;
  /** 清理已被调 */
  called: boolean;
  /** 清理已落定 */
  settled: boolean;
}

class Instance {
  /** 尚未落定的 apply、跟随的清理与 onDispose */
  pending = 0;
  disposeCalled = false;
  /** 自己的服务此刻在容器里：发布被收下、还没自行撤回。之后只会在开始关时被内核整体撤回 */
  offering = false;
  off?: () => void;
  /** 挂在本实例所发布服务上的各次挂载 */
  readonly inbound = new Set<Attachment>();
  constructor(
    readonly id: string,
    readonly index: number,
    readonly gen: number,
    readonly give: () => void,
  ) {}
  get tag(): string {
    return `${this.id}#${this.gen}`;
  }
  /** 从 apply 开始，到 onDispose 执行过且在途回调都落定 */
  get live(): boolean {
    return !this.disposeCalled || this.pending > 0;
  }
}

/**
 * 根提供的名册：每次激活在 apply 开头登记一条。内核撤回这一条的那一刻，就是这次激活开始关（对外的登记被撤回）的那一刻，
 * 世界靠它记下「开始关」
 */
interface Roster {
  enroll(tag: string): () => void;
}
const roster = defineService('zz-fz-roster', (port: BindingPort<Roster>) =>
  port.registrar<string>({ key: tag => tag, register: (provider, tag) => provider.enroll(tag) }),
);

/**
 * 随机插件世界：required 依赖只指向序号更小的提供者（required 之间没有环，没有互相等的几个），optional 依赖任意。
 * 根给的几样（lifecycle、provide、plugins、名册）声明成可选：声明成必需的话，停机时根已被定下要关，激活条件单凭「提供者
 * 在关」就不成立，内核自己「停机之后不再起」的那一道查不到
 */
export function createWorld(seed: number, profile: Profile) {
  const r = stream(seed);
  const slow = profile === 'slow-withdraw';
  const violations: Violation[] = [];
  const trace: string[] = [];
  const t0 = Date.now();
  const note = (line: string) => void trace.push(`${Date.now() - t0} ${line}`);
  const instances: Instance[] = [];
  const latest = new Map<string, Instance>();
  const byTag = new Map<string, Instance>();
  let stopped = false;
  let inflight = 0;
  const flag = (inv: string, detail: string) => void violations.push({ inv, detail });

  const capture = (scope: string): Logger => {
    const warn = (message: string, ...args: unknown[]) => {
      const text = [message, ...args].map(String).join(' ');
      note(`${scope}: ${text}`);
    };
    return { debug() {}, info() {}, warn, error: warn, child: capture };
  };
  const app = new Kernel({ report: reportTo(capture('app')) });
  const host = app.bind({ provide, services });
  const states = () => new Map(app.plugins.getStatus().map(s => [s.instanceId, s.state]));

  const n = 6 + r.int(5);
  const ids = Array.from({ length: n }, (_, i) => `p${i}`);
  const group: number[] = [];
  for (let i = 0; i < n; i++) group.push(i > 0 && r.chance(0.35) ? group[i - 1] : i);
  const descs = new Map(group.map(k => [k, defineService<Impl>(`zz-fz-s${k}`)]));
  const ownName = (i: number) => descs.get(group[i])!.name;
  /** 各插件 required 的服务名 */
  const needs: string[][] = [];

  /**
   * 实例开始关的那一刻（名册上它那一条被撤回）。此刻它显示正在关；它自己的服务此刻还在容器里的话，required 这个服务、
   * 已被定下要关（显示正在关）的别的激活都已关完；这一段同步做完时，挂在它服务上的跟随者的清理都已被调
   */
  const begin = (inst: Instance): void => {
    note(`closing ${inst.tag}`);
    const shown = states();
    if (shown.get(inst.id) !== 'deactivating') flag('I6', `${inst.tag} 开始关时显示 ${shown.get(inst.id)}`);
    const name = ownName(inst.index);
    if (inst.offering)
      ids.forEach((id, j) => {
        const user = latest.get(id);
        if (id !== inst.id && user && shown.get(id) === 'deactivating' && needs[j].includes(name))
          flag('I5', `${inst.tag} 开始关时 ${user.tag} 还没关完，它 required ${name}`);
      });
    queueMicrotask(() => {
      for (const at of inst.inbound)
        if (!at.called) flag('I9', `${inst.tag} 开始关的那一段做完时，挂在它上面的 ${at.follower} 的清理还没被调`);
    });
  };
  host.provide.use(roster, { enroll: tag => () => begin(byTag.get(tag)!) });

  /** 在跑的插件不经正在关就离开在跑（同步段里不可能关完）；点到在跑的插件的拿下动作当场让它显示正在关 */
  const expectTaken = (what: string, before: Map<string, PluginState>, taken: readonly string[]) => {
    const now = states();
    for (const [id, was] of before) {
      const is = now.get(id);
      if (RUNNING.includes(was) && !RUNNING.includes(is) && is !== 'deactivating')
        flag('I6', `${what} 的同步段里 ${id} 从 ${was} 直接变成 ${is}`);
      if (taken.includes(id) && RUNNING.includes(was) && is !== 'deactivating')
        flag('I6', `${what} 之后 ${id} 显示 ${is}，没有显示正在关`);
    }
  };

  const manage = (pm: PluginManagerService, action: (typeof ACTIONS)[number], i: number): void => {
    const id = ids[i];
    const after = stopped;
    inflight++;
    note(`${action}(${id})`);
    const before = states();
    const call =
      action === 'register'
        ? pm.register(defs[i])
        : action === 'redefine'
          ? pm.reload(id, { definition: defs[i] })
          : pm[action](id);
    expectTaken(`${action}(${id})`, before, !after && TAKES.includes(action) ? [id] : []);
    void Promise.resolve(call).then(ok => {
      inflight--;
      if (after && ok) flag('I7', `stop 之后 ${action}(${id}) 返回 true`);
    });
  };

  const defs = ids.map((id, i) => {
    const own = descs.get(group[i])!;
    const required = [...descs].filter(([k]) => group.lastIndexOf(k) < i && r.chance(0.3)).map(([, d]) => d);
    const optionals = [...descs].filter(([k, d]) => k !== group[i] && !required.includes(d) && r.chance(0.15));
    const deps: Uses = Object.fromEntries([
      ...required.map(d => [d.name, d]),
      ...optionals.map(([, d]) => [d.name, optional(d)]),
    ]);
    needs.push(required.map(d => d.name));
    const priority = r.int(3);
    const pr = stream(hash(seed, i));
    let gen = 0;
    // strict 的清理都短；apply 可以慢，但响应 abort
    const timing = (apply: boolean): Timing => {
      const x = pr.int(20);
      if (x < 8) return 'sync';
      return x < 16 || (!slow && !apply) ? 'short' : 'slow';
    };
    const run = (inst: Instance, t: Timing, signal?: AbortSignal): Promise<void> | undefined => {
      if (t === 'sync') return;
      inst.pending++;
      const ms = t === 'short' ? 1 + pr.int(SLOW_MS / 2) : SLOW_MS + 5 + pr.int(2 * SLOW_MS);
      const work = new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        const timer = setTimeout(resolve, ms);
        const abort = () => {
          clearTimeout(timer);
          reject(signal?.reason);
        };
        signal?.addEventListener('abort', abort, { once: true });
      });
      const done = () => void inst.pending--;
      work.then(done, done);
      return work;
    };
    const reenter = (pm: PluginManagerService | undefined) => {
      if (pm && pr.chance(0.08)) manage(pm, pr.pick(ACTIONS), pr.int(n));
    };
    return definePlugin({
      name: id,
      uses: {
        lifecycle: optional(lifecycle),
        provide: optional(provide),
        plugins: optional(pluginsService),
        roster: optional(roster),
        ...deps,
      },
      apply(caps) {
        const refs = caps as unknown as Record<string, ServiceSelection<Impl>>;
        const inst: Instance = new Instance(id, i, ++gen, () => {
          const impl = { id, tag: inst.tag };
          inst.off = caps.provide.use(own, impl, { priority });
          inst.offering = host.services.use.all(own).some(view => view.instance === impl);
        });
        note(`apply ${inst.tag}`);
        if (stopped) flag('I2', `${inst.tag} 在 stop 之后开始 apply`);
        if (instances.some(o => o.id === id && o.live)) flag('I1', `${inst.tag} 开始时旧实例仍未落定`);
        instances.push(inst);
        latest.set(id, inst);
        byTag.set(inst.tag, inst);
        caps.roster.use.add(inst.tag);
        caps.lifecycle.use.onDispose(() => {
          note(`dispose ${inst.tag}`);
          inst.disposeCalled = true;
          const shown = app.plugins.getPlugin(id)?.state;
          if (shown !== 'deactivating') flag('I6', `${inst.tag} 清理时显示 ${shown}`);
          for (const at of inst.inbound)
            if (!at.settled) flag('I9', `${inst.tag} 的清理开始时，挂在它上面的 ${at.follower} 的清理还没落定`);
          reenter(caps.plugins.present ? caps.plugins.use : undefined);
          return run(inst, timing(false));
        });
        for (const name of needs[i]) void refs[name].use.id;
        // 跟随一个 optional 依赖：同一个跟随者的清理落定之前不得重挂；每次挂载记在被挂的那个实例名下
        const watched = optionals[0]?.[1].name;
        if (watched) {
          let attached = 0;
          refs[watched].follow(handle => {
            if (++attached > 1) flag('I8', `${inst.tag} 跟随 ${watched}：上一家的清理还没落定就重挂`);
            const at: Attachment = { follower: inst.tag, called: false, settled: false };
            byTag.get(handle.tag)!.inbound.add(at);
            return () => {
              at.called = true;
              const settle = () => {
                at.settled = true;
                attached--;
              };
              const done = run(inst, timing(false));
              if (!done) return void settle();
              return done.then(settle);
            };
          });
        }
        inst.give();
        reenter(caps.plugins.present ? caps.plugins.use : undefined);
        return run(inst, timing(true), !slow || pr.chance(0.5) ? caps.lifecycle.use.signal : undefined);
      },
    });
  });

  return {
    app,
    r,
    n,
    defs,
    violations,
    trace,
    flag,
    manage,
    inflight: () => inflight,
    /** 停机：同步段之后在跑的都显示正在关；返回时没有活着的激活，跑过 apply 的实例清理都做完了 */
    stop() {
      stopped = true;
      note('stop');
      const before = states();
      const done = app.stop();
      expectTaken('stop', before, [...before.keys()]);
      return done.then(() => {
        note('stopped');
        for (const [id, state] of states())
          if (RUNNING.includes(state) || state === 'deactivating') flag('I4', `停机返回时 ${id} 仍 ${state}`);
        for (const inst of instances) if (inst.live) flag('I4', `停机返回时 ${inst.tag} 的清理还没做完`);
      });
    },
    /** 一半是按插件的偏好（随机挑一个消费者） */
    prefer(i: number) {
      const scope = r.chance(0.5) ? { for: ids[r.int(n)] } : undefined;
      if (r.chance(0.3)) host.services.use.unprefer(ownName(i), scope);
      else host.services.use.prefer(ownName(i), ids[i], scope);
    },
    /** 非管理撤回：插件自己撤掉登记，激活不动 */
    withdraw(i: number) {
      const inst = latest.get(ids[i]);
      if (!inst?.off) return;
      note(`withdraw ${inst.tag}`);
      inst.off();
      inst.off = undefined;
      inst.offering = false;
    },
    /** 撤回过的重新发布：已被定下要关的被拒收 */
    reprovide(i: number) {
      const inst = latest.get(ids[i]);
      if (inst && !inst.off) inst.give();
    },
  };
}
