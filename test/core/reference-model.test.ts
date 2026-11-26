import { describe, expect, it } from 'vitest';
import {
  App,
  definePlugin,
  defineService,
  type Logger,
  lifecycle,
  optional,
  provide,
  type Uses,
} from '../../packages/core/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { stream } from '../helpers/interleave.js';
import {
  type ActivationStep,
  checkOrder,
  type LifecycleEvent,
  type ModelPlugin,
  ReferenceModel,
} from '../helpers/reference-model.js';

// ════════════════════════════════════════════════════════════
// 真内核与参照模型（test/helpers/reference-model.ts）跑同一批场景，查两件事：
//   状态  每次静下来之后与停机之后，各个插件的状态合起来是模型允许的一种样子；
//   先后  全程的生命周期事件是规则允许的一种执行（各句见 checkOrder 的说明）。
// 另有四句在夹具里就地查：停机开始之后发起的管理动作一律被拒；停机之后显示已关闭的，正是停机开始那一刻还活着的那些；
// 还在初始化就被拿下的激活（不论被停机、管理动作、依赖丢失还是别的插件初始化失败），取消信号当场断开；发起过的管理动作
// 最终都落定（一直不落定的由场景的时限报出）。
// 模型不管的那几件见它的文件头；夹具另外不查单个激活自己的时点（登记在收尾之后才撤回、收尾开始时取消信号断开、关闭之后的
// 登记被拒收）。这些 test/core 里都另有用例。
// 场景：几个插件、几个服务，每个插件对每个服务不相干、提供、必需或既提供又必需；初始化可以失败、可以多绕几个微任务；
// 装载（等静下来，或不等）之后做几个管理动作（等静下来比一次，或不等），最后停机（先等静下来或不等），停机一开始把六种
// 管理动作各发一遍。小规模的把角色表穷举一遍，另加带种子的随机场景，与一组手写的、穷举和随机都碰不到的特定场景。
// 插件之间没有可选依赖：它参与关闭的先后，模型不管它，带上它 checkOrder 会把内核照它排出的先后报成违反。
// 夹具只让出微任务，等某一步也只数微任务：内核不用定时器（它能用的宿主全局登记在 test/core/architecture.test.ts）。
// 「静下来」由夹具自己认：发起过的管理动作都返回了，没有还在初始化的激活，被拿下的都关完了，并且之后连着 QUIET 个微任务没有
// 新的事件。内核在两件看得见的事之间绕的微任务数超过 QUIET 的话，夹具会过早判定已静下来，表现为状态对不上，不会漏报。
// 加大随机场景数：AALIS_MODEL_SEEDS=20000；复现单个种子并打印场景与事件：AALIS_MODEL_SEED=38。
// ════════════════════════════════════════════════════════════

const ONE = Number(process.env.AALIS_MODEL_SEED);
const SEEDS = Number(process.env.AALIS_MODEL_SEEDS) || 2000;

const ROLES = ['none', 'provides', 'requires', 'both'] as const;
type Role = (typeof ROLES)[number];
/** 初始化怎样失败：发布之前抛错、发布之后抛错；no 是不失败 */
const FAILS = ['throws-early', 'throws-late'] as const;
type Fail = 'no' | (typeof FAILS)[number];
interface ScenarioPlugin {
  /** 对每个服务的关系 */
  roles: Role[];
  fail: Fail;
  /** 初始化在发布之前、之后各多绕几个微任务；都是 0 时初始化是同步的 */
  beforeTicks: number;
  afterTicks: number;
  /** 收尾与清理各多绕几个微任务 */
  closeTicks: number;
}
/**
 * late 是把装载时留着没装的那个插件登记上；tick 只让出一个微任务；begin、publish、failed 是让出微任务，直到那个插件在
 * 上一个管理动作发起之后开始了初始化、发布了、初始化失败被记下
 */
type Action =
  | 'unload'
  | 'bounce'
  | 'disable'
  | 'enable'
  | 'updateConfig'
  | 'late'
  | 'tick'
  | 'begin'
  | 'publish'
  | 'failed';
type Step = [action: Action, target: number, wait: boolean];
interface Scenario {
  plugins: ScenarioPlugin[];
  /** 装载：整批登记并等静下来、逐个登记逐个等、整批登记不等 */
  load: 'batch' | 'serial' | 'nowait';
  steps: Step[];
  /** 停机之前先等静下来；最后一步已经等过的不必再等 */
  settle: boolean;
}

/** 一个场景里同一个插件正常至多初始化十来次；超过这个数就是内核停不下来了 */
const RUNAWAY = 50;
/** 一个场景正常几毫秒跑完；这么多毫秒还没跑完就是内核在互等 */
const STUCK = 10_000;
/** 停机开始之后才来登记的插件 */
const latecomer = definePlugin({ name: 'zz-rm-latecomer', apply() {} });
/**
 * 比内核整个关闭流程绕的微任务还多：管理动作与停机落在初始化途中的窗口靠它打开；收尾与清理也要绕这么久，才盖得过内核
 * 关闭时自己绕的那几个微任务
 */
const LONG = 30;
/** 连着这么多个微任务没有新的事件、也没有在途的工作，才算静下来 */
const QUIET = LONG;
const ticks = async (count: number): Promise<void> => {
  for (let t = 0; t < count; t++) await null;
};

/** 让内核与模型跑这个场景，返回对不上的各项 */
function run(sc: Scenario): Promise<string[]> {
  const problems: string[] = [];
  const events: LifecycleEvent[] = [];
  const services = sc.plugins[0].roles.map((_, s) => defineService<object>(`zz-rm-s${s}`));
  // 两种跑不完的情形都让这个场景当场报错、点出场景。内核反复初始化同一个插件停不下来：只靠微任务转，用例的时限打断不了，
  // 所以让那一次初始化不再落定。内核互等：什么都不再发生，到时限报错。还有一种拦不了：内核只靠微任务空转、又不再调用
  // 插件的代码，进程里没有可挂的点，整条用例到了时限也停不下来
  const { promise: guard, reject: abort } = deferred<never>();
  const timer = setTimeout(
    () => abort(new Error(`场景 ${STUCK} 毫秒没跑完，内核在互等：${JSON.stringify(sc)}`)),
    STUCK,
  );

  const logger: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => logger };
  const app = new App({ logger });
  const model = new ReferenceModel();

  /** 活着、还没记过被拿下的激活 */
  const up = new Set<string>();
  /** 记过被拿下、还没关完的激活 */
  const closing = new Set<string>();
  /** 发起了、还没返回的管理动作有几个 */
  let flying = 0;
  /** 上一个管理动作发起的时候事件记到了第几个：等某一步的步骤从这里往后找 */
  let since = 0;
  /** 还在初始化的激活，各记它的取消信号 */
  const initializing = new Map<string, AbortSignal>();
  /**
   * 还在初始化的激活被拿下，取消信号当场断开（已经初始化完的只要求到收尾开始时断开）。用例拿「信号没断」当
   * 「发布被收下了」，所以这一句就地查
   */
  const expectAborted = (id: string): void => {
    if (initializing.get(id)?.aborted === false) problems.push(`取消信号：${id} 还在初始化就被拿下，信号没有当场断开`);
  };
  /**
   * 看一眼各插件的状态：条目离开了在跑状态的激活，是上次看过之后被拿下的，同一次看到的记成一个事件；其中转成出错的是
   * 初始化失败的。每记一个事件之前、每个管理动作前后、停机开始之前各看一次，等失败被记下的步骤里每个微任务也看一次
   */
  const scan = (): void => {
    const states = new Map(app.plugins.getStatus().map(status => [status.instanceId, status.state]));
    const ids: string[] = [];
    const failed: string[] = [];
    for (const id of up) {
      const state = states.get(id);
      if (state === 'active' || state === 'activating') continue;
      up.delete(id);
      closing.add(id);
      expectAborted(id);
      (state === 'error' ? failed : ids).push(id);
    }
    if (ids.length + failed.length > 0) events.push({ kind: 'down', ids, failed });
  };
  const record = (kind: ActivationStep, id: string): void => {
    scan();
    if (kind === 'begin') up.add(id);
    if (kind === 'end') initializing.delete(id);
    if (kind === 'closed') closing.delete(id);
    events.push({ kind, id });
  };

  const plugins = sc.plugins.map((plugin, i) => {
    const id = `p${i}`;
    const provides = services.filter((_, s) => plugin.roles[s] === 'provides' || plugin.roles[s] === 'both');
    const requires = services.filter((_, s) => plugin.roles[s] === 'requires' || plugin.roles[s] === 'both');
    const uses: Uses = Object.fromEntries(requires.map(service => [service.name, service]));
    /** 初始化里真正发布的：发布之前就抛错的什么都没发布 */
    const published = plugin.fail === 'throws-early' ? [] : provides;
    let begun = 0;
    const definition = definePlugin({
      name: id,
      // 根给的两个能力声明成可选：声明成必需的话，停机时根在关，激活条件单凭「提供者在关」就不成立、拦住了新的激活，内核自己
      // 「停机之后不再起」的那一道查不到
      uses: { lifecycle: optional(lifecycle), provide: optional(provide), ...uses },
      apply(caps) {
        const { signal, onDrain, onDispose } = caps.lifecycle.use;
        if (++begun > RUNAWAY) {
          abort(new Error(`${id} 初始化了 ${RUNAWAY} 次以上，内核停不下来：${JSON.stringify(sc)}`));
          return new Promise<void>(() => {});
        }
        record('begin', id);
        initializing.set(id, signal);
        // 清理与收尾都在开头登记：初始化失败的也要有「开始关」与「关完」
        onDispose(async () => {
          record('cleaning', id);
          await ticks(plugin.closeTicks);
          record('closed', id);
        });
        onDrain(async () => {
          record('closing', id);
          await ticks(plugin.closeTicks);
          record('drained', id);
        });
        const publish = (): void => {
          if (plugin.fail === 'throws-early') throw new Error(`${id} 初始化失败`);
          for (const service of published) caps.provide.use(service, {});
          // 还在初始化就被拿下的，取消信号当场断开，此后的发布被拒收
          if (!signal.aborted) record('publish', id);
        };
        const finish = (): void => {
          if (plugin.fail === 'throws-late') throw new Error(`${id} 初始化失败`);
        };
        if (plugin.beforeTicks + plugin.afterTicks === 0) {
          try {
            publish();
            finish();
          } finally {
            record('end', id);
          }
          return;
        }
        return ticks(plugin.beforeTicks)
          .then(publish)
          .then(() => ticks(plugin.afterTicks))
          .then(finish)
          .finally(() => record('end', id));
      },
    });
    const desc: ModelPlugin = {
      id,
      requires: requires.map(service => service.name),
      publishes: published.map(service => service.name),
      fails: plugin.fail !== 'no',
    };
    return { definition, desc };
  });
  const descs = plugins.map(plugin => plugin.desc);

  /** 内核显示的样子是不是模型允许的一种：是就让模型只留这一种往下走 */
  const compare = (label: string): void => {
    const kernel = app.plugins
      .getStatus()
      .map(status => `${status.instanceId}=${status.state}`)
      .join(',');
    const allowed = model.possible();
    if (allowed.includes(kernel)) model.observe(kernel);
    else problems.push(`${label}：内核 ${kernel}，模型只允许 ${allowed.join(' 或 ')}`);
  };
  const settled = async (label: string): Promise<void> => {
    for (let quiet = 0; quiet < QUIET; ) {
      const seen = events.length;
      await null;
      // 认作静下来之前再看一眼：没有经插件回调表现出来的拿下在这里记上
      if (quiet === QUIET - 1) scan();
      const busy = flying > 0 || initializing.size > 0 || closing.size > 0 || events.length > seen;
      quiet = busy ? 0 : quiet + 1;
    }
    model.settle();
    compare(label);
  };
  const fired: Array<Promise<unknown>> = [];
  /**
   * 发起一个管理动作：id 是它点到的插件（登记没有），takes 说它要拿下点到的那个的激活。它在调用的同步段里拿下要拿下的
   * 激活，所以调用一返回就看一眼，看到的那一批是它造成的
   */
  const manage = (call: () => Promise<unknown>, id?: string, takes = false): void => {
    scan();
    since = events.length;
    if (id !== undefined) events.push({ kind: 'manage', id, takes });
    flying++;
    fired.push(call().finally(() => flying--));
    scan();
  };

  const drive = async (): Promise<string[]> => {
    // 步骤里留到后面才登记的，装载时先不装
    const held = sc.steps.filter(([action]) => action === 'late').map(([, target]) => target);
    const first = plugins.filter((_, i) => !held.includes(i));
    if (sc.load === 'serial') {
      for (const { definition, desc } of first) {
        manage(() => app.plugin(definition));
        model.register([desc]);
        await settled(`装载 ${desc.id} 之后`);
      }
    } else {
      manage(() => Promise.all(first.map(({ definition }) => app.plugin(definition))));
      model.register(first.map(({ desc }) => desc));
      if (sc.load === 'batch') await settled('装载之后');
    }

    for (const [action, target, wait] of sc.steps) {
      const id = `p${target}`;
      if (action === 'tick') {
        await null;
        continue;
      }
      if (action === 'begin' || action === 'publish' || action === 'failed') {
        // 等不到就照常往下走：只靠微任务转的循环，用例的时限打断不了，所以给个上限
        const reached = (): boolean =>
          events
            .slice(since)
            .some(event =>
              event.kind === 'down'
                ? action === 'failed' && event.failed.includes(id)
                : event.kind === action && event.id === id,
            );
        for (let t = 0; t < 10 * LONG && !reached(); t++) {
          await null;
          if (action === 'failed') scan();
        }
        continue;
      }
      if (action === 'late') {
        manage(() => app.plugin(plugins[target].definition));
        model.register([descs[target]]);
      } else if (action === 'bounce' || action === 'updateConfig') {
        manage(() => (action === 'bounce' ? app.plugins.bounce(id) : app.plugins.updateConfig(id, { v: 1 })), id, true);
        model.reload(id);
      } else {
        manage(() => app.plugins[action](id), id, action !== 'enable');
        model[action](id);
      }
      if (wait) await settled(`${action} ${id} 之后`);
    }
    if (sc.settle) await settled('停机之前');
    scan();
    events.push({ kind: 'stop' });
    up.clear();
    /** 停机关掉的：停机开始的这一刻内核显示在跑的。照内核显示的认，不照夹具记到的：契约没有承诺进入激活与调用初始化在同一个微任务里 */
    const halted = new Set(
      app.plugins
        .getStatus()
        .filter(({ state }) => state === 'active' || state === 'activating')
        .map(({ instanceId }) => instanceId),
    );
    const stopped = app.stop();
    for (const id of halted) expectAborted(id);
    // 停机一开始，六种管理动作就一律被拒：返回 false，不改状态（状态在下面与模型比）
    const refused = await Promise.all([
      app.plugin(latecomer),
      app.plugins.unload('p0'),
      app.plugins.enable('p0'),
      app.plugins.disable('p0'),
      app.plugins.bounce('p0'),
      app.plugins.updateConfig('p0', { v: 1 }),
    ]);
    if (refused.some(Boolean)) problems.push(`停机开始之后的管理动作没有全部被拒：${refused.join(',')}`);
    await stopped;
    events.push({ kind: 'stopped' });
    await Promise.all(fired);
    model.stop();
    compare('停机之后');
    // 模型不知道停机落在在途工作的哪一步，几种可能都放行；谁显示已关闭照停机那一刻看到的来查
    for (const { instanceId, state } of app.plugins.getStatus())
      if ((state === 'disposed') !== halted.has(instanceId))
        problems.push(`停机之后：${instanceId} ${halted.has(instanceId) ? '是' : '不是'}停机关掉的，却显示 ${state}`);
    problems.push(...checkOrder(descs, events));
    if (ONE) console.info(JSON.stringify(sc), '\n', events.map(event => JSON.stringify(event)).join('\n'));
    return problems;
  };
  return Promise.race([drive(), guard]).finally(() => clearTimeout(timer));
}

/** 小规模穷举里每张角色表要跑的操作脚本 */
function scripts(n: number): Array<Pick<Scenario, 'load' | 'steps' | 'settle'>> {
  /**
   * 管理动作或停机落在哪：某个插件（装载不等时是 p0，迟登记时是迟登记的那个）刚开始初始化，或它刚发布。时序全同步的那一档里
   * 它这时已经返回；它起不来的角色表里等到上限为止
   */
  const WHEN = ['begin', 'publish'] as const;
  const list: Array<Pick<Scenario, 'load' | 'steps' | 'settle'>> = [
    { load: 'batch', steps: [], settle: false },
    { load: 'serial', steps: [], settle: false },
    { load: 'batch', steps: [['late', n - 1, true]], settle: false },
  ];
  // 停机落在装载途中
  for (const when of WHEN) list.push({ load: 'nowait', steps: [[when, 0, false]], settle: false });
  for (let t = 0; t < n; t++) {
    list.push({ load: 'batch', steps: [['unload', t, true]], settle: false });
    list.push({ load: 'batch', steps: [['bounce', t, true]], settle: false });
    list.push({
      load: 'batch',
      steps: [
        ['disable', t, true],
        ['enable', t, true],
      ],
      settle: false,
    });
    list.push({ load: 'batch', steps: [['unload', t, false]], settle: false });
    list.push({
      load: 'batch',
      steps: [
        ['bounce', t, false],
        ['tick', 0, false],
      ],
      settle: false,
    });
    // 管理动作落在初始化途中：装载不等，或最后一个插件迟登记、不等
    for (const when of WHEN) {
      list.push({
        load: 'nowait',
        steps: [
          [when, 0, false],
          ['unload', t, false],
        ],
        settle: true,
      });
      list.push({
        load: 'nowait',
        steps: [
          [when, 0, false],
          ['bounce', t, false],
        ],
        settle: false,
      });
      list.push({
        load: 'batch',
        steps: [
          ['late', n - 1, false],
          [when, n - 1, false],
          ['unload', t, false],
        ],
        settle: true,
      });
    }
    for (let u = 0; u < n; u++) {
      if (u === t) continue;
      // 两个管理动作前后脚发起、都不等
      list.push({
        load: 'batch',
        steps: [
          ['unload', t, false],
          ['unload', u, false],
        ],
        settle: true,
      });
      list.push({
        load: 'batch',
        steps: [
          ['disable', t, false],
          ['tick', 0, false],
          ['bounce', u, false],
        ],
        settle: true,
      });
    }
  }
  return list;
}

/** 四档时序：全同步；初始化绕几个微任务，收尾与清理绕得久；迟迟不发布；发布得早、返回得晚 */
const TIMINGS = [
  { beforeTicks: 0, afterTicks: 0, closeTicks: 0 },
  { beforeTicks: 1, afterTicks: 1, closeTicks: LONG },
  { beforeTicks: LONG, afterTicks: 0, closeTicks: 0 },
  { beforeTicks: 1, afterTicks: LONG, closeTicks: 0 },
];

/** n 个插件、k 个服务的全部角色表，各配全部操作脚本与四档时序；last 是最后一个插件的初始化怎样失败 */
function* exhaustive(n: number, k: number, last: Fail): Generator<[name: string, sc: Scenario]> {
  for (let code = 0; code < ROLES.length ** (n * k); code++) {
    const roles = Array.from({ length: n }, (_, i) =>
      Array.from({ length: k }, (_, s) => ROLES[Math.floor(code / ROLES.length ** (i * k + s)) % ROLES.length]),
    );
    for (const [timing, shape] of TIMINGS.entries())
      for (const [at, script] of scripts(n).entries())
        yield [
          `${n}x${k} 末位 ${last} 角色表 ${code} 时序 ${timing} 脚本 ${at}`,
          { plugins: roles.map((row, i) => ({ roles: row, fail: i === n - 1 ? last : 'no', ...shape })), ...script },
        ];
  }
}

function random(seed: number): Scenario {
  const r = stream(seed);
  const n = 2 + r.int(6);
  const k = 1 + r.int(3);
  const plugins: ScenarioPlugin[] = Array.from({ length: n }, () => ({
    roles: Array.from({ length: k }, () =>
      r.pick(['none', 'none', 'provides', 'provides', 'requires', 'requires', 'both'] as const),
    ),
    fail: r.chance(0.75) ? 'no' : r.pick(FAILS),
    beforeTicks: r.pick([0, 1, 2, LONG]),
    afterTicks: r.pick([0, 1, 2, LONG]),
    closeTicks: r.pick([0, 1, 2, LONG]),
  }));
  const steps: Step[] = Array.from({ length: r.int(6) }, () => {
    const action = r.pick(['unload', 'bounce', 'disable', 'enable', 'updateConfig', 'tick'] as const);
    return action === 'tick' ? ['tick', 0, false] : [action, r.int(n), r.chance(0.5)];
  });
  if (r.chance(0.2)) steps.splice(r.int(steps.length + 1), 0, ['late', n - 1, r.chance(0.5)]);
  return { plugins, load: r.pick(['batch', 'batch', 'serial', 'nowait'] as const), steps, settle: r.chance(0.6) };
}

/**
 * 提供者初始化失败、它与靠它的条目站着的使用方正在关的那一段。
 * p0 发布 s0 之后抛错，p1 必需 s0、发布 s1，p2 是 s0 的另一家提供者。重启 p0，等它发布了卸掉 p2，p1 就只靠 p0 的条目站着；
 * 再等 p0 的失败被记下（p1 与它同一批被拿下），接下来就是关的那一段，把之后等的微任务数扫一遍。扫得比那一段长：
 * 末尾几个微任务落在它们已经关完之后
 */
function* duringRollback(): Generator<[name: string, sc: Scenario]> {
  const plain = { fail: 'no', beforeTicks: 0, afterTicks: 0, closeTicks: 0 } as const;
  const trio: ScenarioPlugin[] = [
    { roles: ['provides', 'none'], fail: 'throws-late', beforeTicks: 1, afterTicks: LONG, closeTicks: 2 },
    { roles: ['requires', 'provides'], ...plain },
    { roles: ['provides', 'none'], ...plain },
  ];
  const alone: Step[] = [
    ['bounce', 0, false],
    ['publish', 0, false],
    ['unload', 2, false],
  ];
  for (let gap = 0; gap <= LONG; gap++) {
    const steps: Step[] = [
      ...alone,
      ['failed', 0, false],
      ...Array.from({ length: gap }, (): Step => ['tick', 0, false]),
    ];
    yield [`回滚途中停机，等 ${gap} 个微任务`, { plugins: trio, load: 'batch', steps, settle: false }];
    // 停机之前先启用 p0。落在那一段里时：它记着的失败被清掉，旧的那一次关完之前不起新的
    yield [
      `回滚途中启用失败的提供者再停机，等 ${gap} 个微任务`,
      { plugins: trio, load: 'batch', steps: [...steps, ['enable', 0, false]], settle: false },
    ];
    // 停机之前先卸载、停用或重启不相干的 p3。落在那一段里时：这个动作只拿下 p3，正在关的那一批照旧关完
    for (const action of ['unload', 'disable', 'bounce'] as const)
      yield [
        `回滚途中 ${action} 不相干的插件再停机，等 ${gap} 个微任务`,
        {
          plugins: [...trio, { roles: ['none', 'none'], ...plain }],
          load: 'batch',
          steps: [...steps, [action, 3, false]],
          settle: false,
        },
      ];
  }
  // 另加 p3：必需 s1，先停用着。卸掉 p2 之后启用它：p0 失败之前它建在 p1 上，p0 一失败与 p1 一起被拿下；
  // p0 失败之后 p1 已在关，它留在等待
  for (const fail of ['throws-early', 'no'] as const)
    yield [
      `回滚做完之前启用下游，下游的初始化 ${fail}`,
      {
        plugins: [...trio, { roles: ['none', 'requires'], ...plain, fail }],
        load: 'batch',
        steps: [['disable', 3, true], ...alone, ['enable', 3, false]],
        settle: true,
      },
    ];
}

/** 逐个跑，收下对不上的场景；收满十个就停，够定位了 */
async function sweep(
  scenarios: Iterable<[name: string, sc: Scenario]>,
): Promise<Array<{ name: string; problems: string[] }>> {
  const found: Array<{ name: string; problems: string[] }> = [];
  for (const [name, sc] of scenarios) {
    const problems = await run(sc);
    if (problems.length > 0 && found.push({ name, problems }) === 10) break;
  }
  return found;
}

describe('内核与参照模型跑同一批场景', () => {
  it.skipIf(ONE)(
    '小规模穷举：状态是模型允许的一种样子，事件的先后符合规则',
    async () => {
      expect(await sweep(exhaustive(3, 1, 'no'))).toEqual([]);
      expect(await sweep(exhaustive(3, 1, 'throws-late'))).toEqual([]);
      expect(await sweep(exhaustive(2, 2, 'no'))).toEqual([]);
    },
    120_000,
  );

  it.skipIf(ONE)('提供者初始化失败、它与靠它站着的插件正在关的那一段：状态与先后同样对得上', async () => {
    expect(await sweep(duringRollback())).toEqual([]);
  });

  it(
    '随机场景：状态是模型允许的一种样子，事件的先后符合规则',
    async () => {
      const seeds = ONE ? [ONE] : Array.from({ length: SEEDS }, (_, at) => at + 1);
      expect(await sweep(seeds.map(seed => [`种子 ${seed}`, random(seed)]))).toEqual([]);
    },
    120_000 + SEEDS * 100,
  );
});
