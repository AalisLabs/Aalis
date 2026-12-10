import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACTIONS, createWorld, type Profile, SLOW_MS, type Violation } from '../helpers/interleave.js';

// ════════════════════════════════════════════════════════════
// 管理动作、服务撤回与重新发布、偏好（全局与按插件）切换与停机的随机交错（带种子，全程假时钟）。不变量：
// I1 同一个 id 至多一次激活活着；I2 停机之后不再有初始化开始；I3 停机与管理调用在时限内落定；
// I4 停机返回时没有活着的激活（状态里没有在跑与正在关的，跑过 apply 的实例清理都做完了）；
// I5 一次激活开始关（它对外的登记被撤回）的那一刻，required 它所发布的服务、已经被定下要关的别的激活都已关完；
// I6 被定下要关到关完之间显示 deactivating（拿下动作与停机的同步段之后就显示，开始关与清理时仍显示）；
// I7 停机之后管理动作返回 false；I8 同一个跟随者的清理落定之前不重挂；
// I9 提供者开始关的那一刻，挂在它服务上的跟随者的清理被调；提供者自己的清理开始时，这些清理都已落定。
// 世界里 required 之间没有环，所以没有互相等的几个；optional 依赖不排关闭的先后，不变量里不查它。
// 两档见 Profile：strict 的清理都短、没有非管理撤回；slow-withdraw 两者都允许。任何违例都让用例失败，
// 列出种子与详情。加大种子数：AALIS_FUZZ_SEEDS=2000；复现单个种子并打印全程记录：AALIS_FUZZ_SEED=38。
// ════════════════════════════════════════════════════════════

const ONE = Number(process.env.AALIS_FUZZ_SEED);
const SEEDS = Number(process.env.AALIS_FUZZ_SEEDS) || 150;
const seeds = ONE ? [ONE] : Array.from({ length: SEEDS }, (_, k) => k + 1);
const BOUND = 250 * SLOW_MS;

async function runWorld(seed: number, profile: Profile): Promise<Violation[]> {
  const w = createWorld(seed, profile);
  const { r } = w;
  // 列两次的（reload、withdraw）抽到的机会加倍
  const extra = profile === 'strict' ? [] : (['withdraw', 'withdraw', 'reprovide'] as const);
  const ops = [...ACTIONS, 'reload', 'prefer', ...extra] as const;
  const steps = 60 + r.int(40);
  const stopAt = (steps >> 1) + r.int(steps >> 1);
  const waits: Array<{ what: string; since: number; done?: number }> = [];
  const watch = (what: string, promise: Promise<unknown>) => {
    const wait: (typeof waits)[number] = { what, since: Date.now() };
    waits.push(wait);
    void promise.then(() => {
      wait.done = Date.now();
    });
  };
  watch(
    'plugin',
    Promise.all(
      w.defs.map(definition => w.app.plugins.register(definition, undefined, undefined, { disabled: r.chance(0.1) })),
    ),
  );
  for (let step = 0; step < steps; step++) {
    if (step === stopAt) watch('stop', w.stop());
    const op = r.pick(ops);
    const i = r.int(w.n);
    if (op === 'prefer' || op === 'withdraw' || op === 'reprovide') w[op](i);
    else w.manage(w.app.plugins, op, i, r.int(9));
    await vi.advanceTimersByTimeAsync(r.int(31));
  }
  for (let t = 0; t < BOUND && (w.inflight() > 0 || waits.some(x => x.done === undefined)); t += 20)
    await vi.advanceTimersByTimeAsync(20);
  for (const x of waits) if (x.done === undefined || x.done - x.since > BOUND) w.flag('I3', `${x.what} 未在时限内落定`);
  if (w.inflight() > 0) w.flag('I3', `${w.inflight()} 个管理调用未落定`);
  if (ONE) console.info(w.trace.join('\n'));
  return w.violations;
}

async function sweep(profile: Profile) {
  const found: Array<Violation & { seed: number }> = [];
  for (const seed of seeds) for (const v of await runWorld(seed, profile)) found.push({ seed, ...v });
  return found;
}

describe('插件管理随机交错（规则 3、6、11、12、13、15、16、17）', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it.each(['strict', 'slow-withdraw'] as const)(
    '%s：不变量全部成立',
    async profile => {
      expect(await sweep(profile)).toEqual([]);
    },
    120_000 + seeds.length * 1000,
  );
});
