import { describe, expect, it } from 'vitest';
import type { BoundTools, RegisteredTool } from '../../packages/api-tools/src/index.js';
import { registerEvaluateTools } from '../../packages/plugin-tool-math/src/tools/evaluate.js';
import { registerFinancialTools } from '../../packages/plugin-tool-math/src/tools/financial.js';
import { registerNumberTheoryTools } from '../../packages/plugin-tool-math/src/tools/number-theory.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { callWithin } from '../fixtures/tool-call.js';
import { mulberry32 } from '../helpers/interleave.js';

type Tool = Omit<RegisteredTool, 'pluginName'>;

function registered(register: (tools: BoundTools) => void): Tool {
  let tool: Tool | undefined;
  register(
    stubBoundTools({
      onRegister: t => {
        tool = t;
      },
    }),
  );
  if (!tool) throw new Error('工具未注册');
  return tool;
}

const numberTheory = () => registered(registerNumberTheoryTools);
const evaluate = () => registered(registerEvaluateTools);

// math_number_theory 的最大公约数、最小公倍数、阶乘、组合数、排列数与 math_eval 共用 lib/expression 的实现：后四种用精确的
// 整数运算，数论交回十进制字符串（入口另查整数参数是安全整数，见下）；越界由外层 catch 转成工具 error。
describe('math_number_theory 的取整与取绝对值', () => {
  it('非整数与负数照常规整；阶乘只收非负整数', async () => {
    const tool = numberTheory();
    expect(await callWithin(1000, tool, { operation: 'gcd', numbers: [-12.4, 18, 30] })).toEqual({ gcd: 6 });
    expect(await callWithin(1000, tool, { operation: 'lcm', numbers: [-4, 6.2] })).toEqual({ lcm: '12' });
    expect(await callWithin(1000, tool, { operation: 'combination', n: 5.4, k: 2 })).toEqual({
      n: 5.4,
      k: 2,
      result: '10',
    });
    expect(await callWithin(1000, tool, { operation: 'permutation', n: 5, k: 1.6 })).toEqual({
      n: 5,
      k: 1.6,
      result: '20',
    });
    expect(await callWithin(1000, tool, { operation: 'factorial', n: 5 })).toEqual({ n: 5, factorial: '120' });
    expect(await callWithin(1000, tool, { operation: 'factorial', n: 3.5 })).toEqual({ error: '阶乘仅支持非负整数' });
    expect(await callWithin(1000, tool, { operation: 'factorial', n: -1 })).toEqual({ error: '阶乘仅支持非负整数' });
  });

  // 查范围的值与拿去算的值是同一个：拿没取整的值查，m = 0.4 过了检查、取整成 0 再算，模逆元交回 null 当成功
  it('范围检查用取整后的值：取整后在范围内的照算，不在的回错误', async () => {
    const tool = numberTheory();
    const call = (args: Record<string, unknown>) => callWithin(1000, tool, args);
    const badModulus = { error: '模数 m 必须为正整数' };
    expect(await call({ operation: 'mod_inverse', n: 1, m: 0.4 })).toEqual(badModulus);
    expect(await call({ operation: 'mod_pow', n: 2, k: 3, m: 0.4 })).toEqual(badModulus);
    expect(await call({ operation: 'mod_inverse', n: 3, m: 6.6 })).toEqual({ n: 3, modulus: 6.6, inverse: 5 });
    expect(await call({ operation: 'nth_prime', n: 0.6 })).toEqual({ n: 0.6, prime: 2 });
    expect(await call({ operation: 'nth_prime', n: 100000.4 })).toEqual({ n: 100000.4, prime: 1299709 });
    expect(await call({ operation: 'nth_prime', n: 0.4 })).toEqual({ error: 'n 应在 1-100000 之间' });
    expect(await call({ operation: 'fibonacci', n: -0.4 })).toEqual({ n: -0.4, fibonacci: '0' });
    expect(await call({ operation: 'fibonacci', n: 1000.6 })).toEqual({ error: 'n 应在 0-1000 之间' });
  });
});

// ════════════════════════════════════════════════════════════
// 数论与金融的算法都是同步循环：一次调用跑不完就占住整个进程，停机的计时器也不动。入口限规模：
// 数论的整数参数须是安全整数，入口以内的数都算得完（见下一组）；金融的期数、年限须在上界以内；当成数组用的参数须是数组。
// ════════════════════════════════════════════════════════════

describe('math_number_theory 在入口限规模', () => {
  // 模型写 1e999 时参数解析出 Infinity，不是数字的字符串取出来是 NaN：扩展欧几里得永不结束，别的运算交回不对的结果或报出与参数
  // 对不上的错。超过安全整数的数加 1 不再变大，它经 JSON 传进来时也不一定是调用方写的那个数，模幂照算会交回不是原题的结果，
  // 能精确表示的（如 1e20）同样拒绝
  it.each([
    ['is_prime', { n: Number.POSITIVE_INFINITY }],
    ['mod_inverse', { n: 3, m: Number.POSITIVE_INFINITY }],
    ['mod_inverse', { n: 'x', m: 7 }],
  ])('%s %o：当场回错误，不进循环', async (operation, extra) => {
    const out = await callWithin(1000, numberTheory(), { operation, ...extra });
    expect(out.error).toMatch(/^\w+ 必须是有限数，取整后绝对值不超过 9007199254740991$/);
  });

  // 每种运算用到的每个参数都查：别的参数给能算的小数，只有这一个超出，报的就是它（gcd、lcm 没给 numbers 时用 n、k）
  it.each([
    ...['gcd', 'lcm', 'combination', 'permutation'].flatMap(op => [
      [op, 'n'],
      [op, 'k'],
    ]),
    ['mod_pow', 'n'],
    ['mod_pow', 'k'],
    ['mod_pow', 'm'],
    ['mod_inverse', 'n'],
    ['mod_inverse', 'm'],
    ...[
      'is_prime',
      'prime_factors',
      'nth_prime',
      'fibonacci',
      'factorial',
      'euler_totient',
      'is_perfect',
      'divisors',
      'digital_root',
    ].map(op => [op, 'n']),
  ])('%s 的 %s 超出安全整数：当场回错误', async (operation, key) => {
    const out = await callWithin(1000, numberTheory(), { operation, n: 7, k: 3, m: 11, [key]: 1e20 });
    expect(out.error).toBe(`${key} 必须是有限数，取整后绝对值不超过 9007199254740991`);
  });

  // 只有 end 超出：2^53 之后加 1 不再变大，相邻的整数分不出，区间里超出的那些数算不准
  it('primes_in_range 只有 end 超出安全整数：当场回错误', async () => {
    const out = await callWithin(1000, numberTheory(), {
      operation: 'primes_in_range',
      start: 9007199254740980,
      end: 9007199254740994,
    });
    expect(out.error).toBe('end 必须是有限数，取整后绝对值不超过 9007199254740991');
  });

  // 没给 end 时拿 n 当 end，同上一条
  it('primes_in_range 没给 end、n 超出安全整数：当场回错误', async () => {
    const out = await callWithin(1000, numberTheory(), {
      operation: 'primes_in_range',
      start: 9007199254740980,
      n: 9007199254740994,
    });
    expect(out.error).toBe('n 必须是有限数，取整后绝对值不超过 9007199254740991');
  });

  // 只有 start 超出：Infinity（模型写的 1e999）让区间筛一步不走，把空的素数表当结果交回
  it('primes_in_range 只有 start 超出安全整数：当场回错误', async () => {
    const out = await callWithin(1000, numberTheory(), {
      operation: 'primes_in_range',
      start: Number.POSITIVE_INFINITY,
      end: 100,
    });
    expect(out.error).toBe('start 必须是有限数，取整后绝对值不超过 9007199254740991');
  });

  // 与 math_financial 同一口径：入口只查这种运算用到的参数，用不到的带着什么都照常算
  it.each([
    ['gcd 给了 numbers，不用 n', { operation: 'gcd', numbers: [12, 18], n: 1e20 }, { gcd: 6 }],
    ['is_prime 不用 numbers', { operation: 'is_prime', n: 7, numbers: '7' }, { n: 7, isPrime: true }],
    [
      'primes_in_range 给了 end，不用 n',
      { operation: 'primes_in_range', start: 2, end: 10, n: Number.POSITIVE_INFINITY },
      { start: 2, end: 10, primes: [2, 3, 5, 7] },
    ],
  ])('%s：不查用不到的参数', async (_label, args, expected) => {
    expect(await callWithin(1000, numberTheory(), args)).toEqual(expected);
  });

  it.each([
    ['gcd', [1e18, 1e17]],
    ['lcm', [4, Number.POSITIVE_INFINITY]],
  ])('%s 的 numbers %o：多数版本的各项同样须是安全整数', async (operation, numbers) => {
    const out = await callWithin(1000, numberTheory(), { operation, numbers });
    expect(out.error).toBe('numbers 的每一项必须是有限数，取整后绝对值不超过 9007199254740991');
  });

  // 执行器不按声明查类型：带 length 的对象让循环按 length 走（1e15 走不完），字符串按字符取项，都绕过逐项的检查
  it.each([
    ['gcd', { 0: 12, 1: 18, length: 1e15 }],
    ['lcm', { 0: Number.POSITIVE_INFINITY, 1: 3, length: 2 }],
    ['gcd', '1e999'],
  ])('%s 的 numbers 不是数组 %o：当场回错误', async (operation, numbers) => {
    const out = await callWithin(1000, numberTheory(), { operation, numbers });
    expect(out).toEqual({ error: 'numbers 必须是数组' });
  });

  it('安全整数以内照常算，上限本身也收', async () => {
    const tool = numberTheory();
    expect(await callWithin(1000, tool, { operation: 'prime_factors', n: 2 ** 52 })).toEqual({
      n: 2 ** 52,
      factors: [{ factor: 2, count: 52 }],
    });
    expect(await callWithin(1000, tool, { operation: 'is_prime', n: Number.MAX_SAFE_INTEGER })).toEqual({
      n: Number.MAX_SAFE_INTEGER,
      isPrime: false,
    });
    expect(await callWithin(1000, tool, { operation: 'mod_inverse', n: 3, m: 7 })).toEqual({
      n: 3,
      modulus: 7,
      inverse: 5,
    });
  });
});

// ════════════════════════════════════════════════════════════
// 入口以内的数都算得完、结果精确：质数判定与因数分解用 Miller–Rabin 与 Pollard rho，第 n 个素数与区间素数用筛法；阶乘、
// 组合数、排列数、最小公倍数、模逆元用整数运算，前四种交回十进制字符串，超过 Number.MAX_VALUE 的回错误。
// 调用都经 callWithin 限时（同步循环占住事件循环，用例自己的时限打断不了）。一般的时限与 vitest 的用例时限相同，只拦一直算下去
// 的情形；接近 2^53 的单个数运算与第 100000 个素数另给 QUICK_LIMIT：现在都只要几毫秒，退回逐个试除时要半秒到几秒。
// ════════════════════════════════════════════════════════════

const LIMIT = 30_000;
const QUICK_LIMIT = 200;
/** 安全整数以内最大的素数 */
const MAX_SAFE_PRIME = 9007199254740881;

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const factorialOf = (n: number) => range(1, n).reduce((acc, i) => acc * BigInt(i), 1n);

/** 逐个试除的分解，作比对用 */
function trialFactors(n: number): { factor: number; count: number }[] {
  const factors: { factor: number; count: number }[] = [];
  let rest = Math.abs(n);
  for (let d = 2; d * d <= rest; d++) {
    let count = 0;
    while (rest % d === 0) {
      rest /= d;
      count++;
    }
    if (count > 0) factors.push({ factor: d, count });
  }
  if (rest > 1) factors.push({ factor: rest, count: 1 });
  return factors;
}

/** 逐个试除的质数判定，作比对用：遇到第一个因子就停 */
function trialIsPrime(n: number): boolean {
  for (let d = 2; d * d <= n; d++) if (n % d === 0) return false;
  return n >= 2;
}

/** 抽查大数用的 Miller–Rabin：底数取前 12 个素数，对 3.18×10^23 以内的数是确定的 */
function referenceIsPrime(n: number): boolean {
  if (n % 2 === 0) return n === 2;
  const big = BigInt(n);
  const powMod = (base: bigint, exp: bigint) => {
    let result = 1n;
    for (let b = base % big, e = exp; e > 0n; e >>= 1n, b = (b * b) % big) if (e & 1n) result = (result * b) % big;
    return result;
  };
  let d = big - 1n;
  let s = 0;
  while (d % 2n === 0n) {
    d /= 2n;
    s++;
  }
  return [2n, 3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n].every(a => {
    let x = powMod(a, d);
    if (x === 1n || x === big - 1n) return true;
    for (let i = 1; i < s; i++) {
      x = (x * x) % big;
      if (x === big - 1n) return true;
    }
    return false;
  });
}

describe('math_number_theory 在入口以内算得完、结果精确', () => {
  const tool = numberTheory();
  const call = (args: Record<string, unknown>) => callWithin(LIMIT, tool, args);
  const quick = (args: Record<string, unknown>) => callWithin(QUICK_LIMIT, tool, args);

  it('入口上限附近的素数：判定、分解、欧拉函数、因数列表、完全数，都很快算完', async () => {
    const p = MAX_SAFE_PRIME;
    expect(await quick({ operation: 'is_prime', n: p })).toEqual({ n: p, isPrime: true });
    expect(await quick({ operation: 'prime_factors', n: p })).toEqual({ n: p, factors: [{ factor: p, count: 1 }] });
    expect(await quick({ operation: 'euler_totient', n: p })).toEqual({ n: p, totient: p - 1 });
    expect(await quick({ operation: 'divisors', n: p })).toEqual({ n: p, divisors: [1, p] });
    expect(await quick({ operation: 'is_perfect', n: p })).toEqual({ n: p, isPerfect: false });
    const max = Number.MAX_SAFE_INTEGER;
    expect(await quick({ operation: 'is_perfect', n: max })).toEqual({ n: max, isPerfect: false });
  });

  it('两个接近 √(2^53) 的素数之积，都很快算完', async () => {
    const [p, q] = [94906247, 94906249];
    const n = p * q;
    expect(await quick({ operation: 'is_prime', n })).toEqual({ n, isPrime: false });
    expect(await quick({ operation: 'prime_factors', n })).toEqual({
      n,
      factors: [
        { factor: p, count: 1 },
        { factor: q, count: 1 },
      ],
    });
    expect(await quick({ operation: 'euler_totient', n })).toEqual({ n, totient: (p - 1) * (q - 1) });
    expect(await quick({ operation: 'divisors', n })).toEqual({ n, divisors: [1, p, q, n] });
  });

  it('有小因子的大数照常', async () => {
    const n = 2 ** 52;
    expect(await call({ operation: 'euler_totient', n })).toEqual({ n, totient: 2 ** 51 });
    expect(await call({ operation: 'divisors', n })).toEqual({ n, divisors: range(0, 52).map(i => 2 ** i) });
    const mixed = 2 ** 10 * 3 ** 5 * 41 * 43 * 9973;
    expect(await call({ operation: 'prime_factors', n: mixed })).toEqual({ n: mixed, factors: trialFactors(mixed) });
  });

  // 对前几个素数底数都是强伪素数：底数取少了会判成素数
  it.each([
    [3215031751, [151, 751, 28351]],
    [2152302898747, [6763, 10627, 29947]],
    [3474749660383, [1303, 16927, 157543]],
    [341550071728321, [10670053, 32010157]],
  ])('强伪素数 %d 判为合数并分解正确', async (n, primes) => {
    expect(await call({ operation: 'is_prime', n })).toEqual({ n, isPrime: false });
    expect(await call({ operation: 'prime_factors', n })).toEqual({
      n,
      factors: primes.map(factor => ({ factor, count: 1 })),
    });
  });

  it.each([6, 28, 496, 8128, 33550336, 8589869056, 137438691328])('完全数 %d', async n => {
    expect(await call({ operation: 'is_perfect', n })).toEqual({ n, isPerfect: true });
  });

  // 去掉小素数之后还是合数的才用到 Pollard rho：比对的数里含 41 以上素数的两两乘积与立方
  it('质数判定、因数分解、欧拉函数、因数列表、完全数在小范围与逐个试除相同', async () => {
    const primes = range(41, 113).filter(trialIsPrime);
    const numbers = [
      ...range(-3, 1000),
      ...primes.flatMap((p, i) => primes.slice(i).map(q => p * q)),
      ...primes.map(p => p ** 3),
    ];
    for (const n of numbers) {
      const factors = trialFactors(n);
      const divisors = range(1, Math.abs(n)).filter(d => n % d === 0);
      const totient =
        n > 0 ? factors.reduce((acc, { factor, count }) => acc * factor ** (count - 1) * (factor - 1), 1) : 0;
      expect(await call({ operation: 'is_prime', n })).toEqual({ n, isPrime: trialIsPrime(n) });
      expect(await call({ operation: 'prime_factors', n })).toEqual({ n, factors });
      expect(await call({ operation: 'euler_totient', n })).toEqual({ n, totient });
      expect(await call({ operation: 'divisors', n })).toEqual({ n, divisors });
      expect(await call({ operation: 'is_perfect', n })).toEqual({
        n,
        isPerfect: n > 0 && divisors.reduce((a, b) => a + b, 0) === 2 * n,
      });
    }
  });

  it('第 n 个素数：小的 n 与逐个试除相同，大的照常，第 100000 个很快算完', async () => {
    const primes = range(2, 2000).filter(trialIsPrime);
    for (let n = 1; n <= 300; n++) {
      expect(await call({ operation: 'nth_prime', n })).toEqual({ n, prime: primes[n - 1] });
    }
    expect(await call({ operation: 'nth_prime', n: 78498 })).toEqual({ n: 78498, prime: 999983 });
    expect(await quick({ operation: 'nth_prime', n: 100000 })).toEqual({ n: 100000, prime: 1299709 });
  });

  it.each([
    [-10, 3000],
    [0, 1],
    [2, 2],
    [4, 4],
    [97, 97],
    // 区间以奇素数的平方结尾：筛用的素数要取到 √end，少取一个就划不掉它
    [9, 9],
    [25, 25],
    // 区间里有 √end 以内素数的平方
    [10007 ** 2 - 300, 10007 ** 2 + 300],
    [1e9 - 2000, 1e9 + 2000],
    [1e10, 1e10 + 3000],
  ])('区间素数 [%d, %d] 与逐个试除相同', async (start, end) => {
    expect(await call({ operation: 'primes_in_range', start, end })).toEqual({
      start,
      end,
      primes: range(Math.max(start, 2), end).filter(trialIsPrime),
    });
  });

  it('贴着入口上限、宽 10^6 的区间算得完：两端各抽查一段，与逐个 Miller–Rabin 相同', async () => {
    const end = Number.MAX_SAFE_INTEGER;
    const start = end - 1_000_000;
    const out = await call({ operation: 'primes_in_range', start, end });
    expect(out).toMatchObject({ start, end, primes: expect.any(Array) });
    const primes = out.primes as number[];
    expect(primes.filter(p => p <= start + 3000)).toEqual(range(start, start + 3000).filter(referenceIsPrime));
    expect(primes.filter(p => p >= end - 3000)).toEqual(range(end - 3000, end).filter(referenceIsPrime));
    expect(primes.at(-1)).toBe(MAX_SAFE_PRIME);
  });

  it('阶乘、组合数、排列数、最小公倍数交回精确的十进制字符串', async () => {
    const factorial170 = String(factorialOf(170));
    expect(await call({ operation: 'factorial', n: 0 })).toEqual({ n: 0, factorial: '1' });
    expect(await call({ operation: 'factorial', n: 23 })).toEqual({ n: 23, factorial: '25852016738884976640000' });
    expect(await call({ operation: 'factorial', n: 170 })).toEqual({ n: 170, factorial: factorial170 });
    expect(await call({ operation: 'combination', n: 60, k: 30 })).toEqual({
      n: 60,
      k: 30,
      result: '118264581564861424',
    });
    expect(await call({ operation: 'combination', n: 100, k: 50 })).toEqual({
      n: 100,
      k: 50,
      result: '100891344545564193334812497256',
    });
    expect(await call({ operation: 'permutation', n: 30, k: 20 })).toEqual({
      n: 30,
      k: 20,
      result: '73096577329197271449600000',
    });
    expect(await call({ operation: 'permutation', n: 170, k: 170 })).toEqual({ n: 170, k: 170, result: factorial170 });
    expect(await call({ operation: 'lcm', numbers: range(1, 50) })).toEqual({ lcm: '3099044504245996706400' });
    const max = Number.MAX_SAFE_INTEGER;
    expect(await call({ operation: 'lcm', n: max, k: max - 1 })).toEqual({ lcm: '81129638414606654674191240921090' });
  });

  it('k 很大但结果小的照常，k 不在 0 到 n 之间的为 0', async () => {
    const n = Number.MAX_SAFE_INTEGER;
    expect(await call({ operation: 'combination', n, k: n - 1 })).toEqual({ n, k: n - 1, result: String(n) });
    expect(await call({ operation: 'combination', n, k: n })).toEqual({ n, k: n, result: '1' });
    expect(await call({ operation: 'combination', n: 1e15, k: 1e15 - 2 })).toEqual({
      n: 1e15,
      k: 1e15 - 2,
      result: '499999999999999500000000000000',
    });
    expect(await call({ operation: 'permutation', n, k: 1 })).toEqual({ n, k: 1, result: String(n) });
    expect(await call({ operation: 'combination', n: 5, k: 6 })).toEqual({ n: 5, k: 6, result: '0' });
    expect(await call({ operation: 'permutation', n: 5, k: -1 })).toEqual({ n: 5, k: -1, result: '0' });
  });

  it('结果超过 Number.MAX_VALUE 的回错误，不超过的照常', async () => {
    const tooLarge = { error: `结果大于 ${Number.MAX_VALUE}，超出可算的范围` };
    expect(await call({ operation: 'factorial', n: 171 })).toEqual(tooLarge);
    expect(await call({ operation: 'factorial', n: Number.MAX_SAFE_INTEGER })).toEqual(tooLarge);
    expect(await call({ operation: 'combination', n: 2000, k: 1000 })).toEqual(tooLarge);
    expect(await call({ operation: 'combination', n: 1030, k: 515 })).toEqual(tooLarge);
    expect(await call({ operation: 'combination', n: 1029, k: 514 })).toEqual({
      n: 1029,
      k: 514,
      result: String(factorialOf(1029) / factorialOf(514) / factorialOf(515)),
    });
    expect(await call({ operation: 'permutation', n: 171, k: 171 })).toEqual(tooLarge);
    expect(await call({ operation: 'lcm', numbers: range(1, 709) })).toEqual(tooLarge);
    expect((await call({ operation: 'lcm', numbers: range(1, 708) })).lcm).toHaveLength(307);
  });

  it('有 0 时最小公倍数为 0，前面的项再大也是', async () => {
    expect(await call({ operation: 'lcm', numbers: [...range(1, 709), 0] })).toEqual({ lcm: '0' });
  });

  it('模逆元精确：模数接近 2^53、n 为负时也对；没有逆元的回错误', async () => {
    expect(await call({ operation: 'mod_inverse', n: 592387, m: 8442638980141552 })).toEqual({
      n: 592387,
      modulus: 8442638980141552,
      inverse: 3328188684891019,
    });
    const max = Number.MAX_SAFE_INTEGER;
    expect(await call({ operation: 'mod_inverse', n: -max, m: 3 })).toEqual({ n: -max, modulus: 3, inverse: 2 });
    expect(await call({ operation: 'mod_inverse', n: 5, m: 1 })).toEqual({ n: 5, modulus: 1, inverse: 0 });
    expect(await call({ operation: 'mod_inverse', n: 6, m: 9 })).toEqual({ error: '6 在模 9 下无逆元' });
  });

  // 一半的模数贴着 2^53，另一半与 n 的数量级随机，n 一半为负。逆元在 [0, m) 里只有一个，用 BigInt 核对 n·逆元 ≡ 1 (mod m)
  // 就核对了结果本身；回无逆元的，核对 n 与 m 确实不互素
  it('模逆元与 BigInt 逐个核对：固定种子的 3000 组随机输入', async () => {
    const random = mulberry32(20261204);
    /** [0, 2^53) 里均匀的整数：两个随机数拼成 53 位 */
    const uniform = () => Math.floor(random() * 2 ** 21) * 2 ** 32 + Math.floor(random() * 2 ** 32);
    /** 各数量级都取得到：均匀的整数再除以随机的 2 的幂 */
    const anyMagnitude = () => Math.floor(uniform() / 2 ** Math.floor(random() * 53));
    const gcdOf = (a: bigint, b: bigint): bigint => (b === 0n ? a : gcdOf(b, a % b));
    for (let i = 0; i < 3000; i++) {
      const m = i % 2 === 0 ? Number.MAX_SAFE_INTEGER - Math.floor(random() * 2 ** 32) : Math.max(1, anyMagnitude());
      const n = random() < 0.5 ? -anyMagnitude() : anyMagnitude();
      const [bigN, bigM] = [BigInt(n), BigInt(m)];
      const out = await call({ operation: 'mod_inverse', n, m });
      if (gcdOf(bigN < 0n ? -bigN : bigN, bigM) === 1n) {
        expect(out, `n = ${n}, m = ${m}`).toMatchObject({ n, modulus: m, inverse: expect.any(Number) });
        const inverse = BigInt(out.inverse as number);
        expect(inverse >= 0n && inverse < bigM && (bigN * inverse - 1n) % bigM === 0n, `n = ${n}, m = ${m}`).toBe(true);
      } else {
        expect(out).toEqual({ error: `${n} 在模 ${m} 下无逆元` });
      }
    }
  });

  it('模幂的指数为负时先求逆元再求幂，没有逆元的回错误', async () => {
    expect(await call({ operation: 'mod_pow', n: 2, k: 10, m: 1000 })).toEqual({
      base: 2,
      exponent: 10,
      modulus: 1000,
      result: '24',
    });
    expect(await call({ operation: 'mod_pow', n: 2, k: -1, m: 5 })).toEqual({
      base: 2,
      exponent: -1,
      modulus: 5,
      result: '3',
    });
    expect(await call({ operation: 'mod_pow', n: 3, k: -2, m: 7 })).toEqual({
      base: 3,
      exponent: -2,
      modulus: 7,
      result: '4',
    });
    expect(await call({ operation: 'mod_pow', n: 592387, k: -1, m: 8442638980141552 })).toEqual({
      base: 592387,
      exponent: -1,
      modulus: 8442638980141552,
      result: '3328188684891019',
    });
    expect(await call({ operation: 'mod_pow', n: 6, k: -1, m: 9 })).toEqual({
      error: '6 在模 9 下无逆元，指数不能为负',
    });
  });
});

// ════════════════════════════════════════════════════════════
// math_eval 按浮点算，整数函数例外：factorial、comb、perm、gcd、lcm 用整数运算算出精确值，参数取整后与结果都须是安全整数，
// 超出时回错误。更大的整数在浮点里只是近似值，当成准确值交回就错了，拿它再算的最小公倍数连数量级都会错。
// ════════════════════════════════════════════════════════════

describe('math_eval 的整数函数算准，超出安全整数时报错', () => {
  const tool = evaluate();
  const call = (expression: string) => callWithin(LIMIT, tool, { expression });
  const MAX = BigInt(Number.MAX_SAFE_INTEGER);
  const exact = (expression: string, value: bigint) => ({
    expression,
    result: Number(value),
    resultStr: String(value),
  });
  const tooLarge = (expression: string) => ({ expression, error: `结果大于 ${MAX}，超出可算的范围` });
  /** 刚超过 √(2^53) 的两个素数，积大于 2^53 */
  const [p, q] = [94906297, 94906319];

  // 浮点逐步乘除时中间的积超过 2^53 而舍入，结果在安全整数以内也会差 1
  it('结果在安全整数以内的交回精确值', async () => {
    for (const [expression, value] of [
      ['comb(56, 28)', 7648690600760440n],
      ['comb(3882, 5)', 7327861252178796n],
      ['comb(9007199254740991, 9007199254740990)', MAX],
      ['comb(5.4, 2)', 10n],
      ['comb(5, 6)', 0n],
      ['factorial(18)', factorialOf(18)],
      ['perm(5, 2)', 20n],
      ['perm(5, -1)', 0n],
      ['perm(-3, 2)', 0n],
      ['lcm(-4, 6.2)', 12n],
      ['lcm(0, 9007199254740991)', 0n],
      ['gcd(-12.4, 18)', 6n],
    ] as const) {
      expect(await call(expression)).toEqual(exact(expression, value));
    }
  });

  it('结果超过安全整数的回错误，不交回近似值：25!、C(100,50)、超过 2^53 的最小公倍数与套着它的最小公倍数', async () => {
    for (const expression of [
      'factorial(19)',
      'factorial(25)',
      'factorial(170)',
      'comb(57, 28)',
      'comb(100, 50)',
      'perm(30, 20)',
      `lcm(${p}, ${q})`,
      `lcm(lcm(${p}, ${q}), ${p})`,
      // 结果很大的组合数、排列数几十步之内就超出，不跑上十万次循环
      'comb(300000, 150000)',
      'perm(200000, 150000)',
    ]) {
      expect(await call(expression)).toEqual(tooLarge(expression));
    }
  });

  // 2^53 之后相邻的整数取出来是同一个值：9007199254740993 解析出来是 2^53，comb 的两个参数都成了 2^53、交回 1（应为 2^53 + 1），
  // gcd 交回 1（2^53 + 1 是 3 的倍数，应为 3）；不是有限数的参数原先交回 null 或另一个参数
  it('comb、perm、gcd、lcm 的参数取整后超出安全整数的回错误', async () => {
    for (const [name, expression] of [
      ['comb', 'comb(9007199254740993, 9007199254740992)'],
      ['gcd', 'gcd(9007199254740993, 3)'],
      ['perm', 'perm(1e18, 2)'],
      ['lcm', 'lcm(2, inf)'],
    ] as const) {
      expect(await call(expression)).toEqual({
        expression,
        error: `${name} 的参数必须是有限数，取整后绝对值不超过 ${MAX}`,
      });
    }
  });

  it('内层函数的结果不是有限数时立即报错', async () => {
    expect(await call('gcd(3, sqrt(-1))')).toEqual({ expression: 'gcd(3, sqrt(-1))', error: '需要有限数' });
  });

  // 各数量级的参数都取得到；结果在安全整数以内的交回精确值，超出的回错误，都与 BigInt 算出的核对
  it('与 BigInt 逐个核对：固定种子的随机输入', async () => {
    const random = mulberry32(20261205);
    /** [0, 2^53) 里均匀的整数：两个随机数拼成 53 位 */
    const uniform = () => Math.floor(random() * 2 ** 21) * 2 ** 32 + Math.floor(random() * 2 ** 32);
    /** 各数量级都取得到：均匀的整数再除以随机的 2 的幂 */
    const anyMagnitude = () => Math.floor(uniform() / 2 ** Math.floor(random() * 53));
    const below = (bound: number) => Math.floor(random() * bound);
    /** n·(n − 1)·…·(n − count + 1) */
    const fallingProduct = (n: number, count: number) =>
      range(0, count - 1).reduce((acc, i) => acc * BigInt(n - i), 1n);
    const gcdOf = (a: bigint, b: bigint): bigint => (b === 0n ? a : gcdOf(b, a % b));
    const check = async (expression: string, value: bigint) =>
      expect(await call(expression), expression).toEqual(
        value <= MAX ? exact(expression, value) : tooLarge(expression),
      );

    for (let n = 0; n <= 30; n++) await check(`factorial(${n})`, factorialOf(n));
    for (let i = 0; i < 1000; i++) {
      // k 一半取得小，一半贴着 n（可能小于 0）
      const n = anyMagnitude();
      const k = random() < 0.5 ? below(40) : n - below(40);
      const smaller = Math.min(k, n - k);
      await check(`comb(${n}, ${k})`, smaller < 0 ? 0n : fallingProduct(n, smaller) / factorialOf(smaller));
    }
    for (let i = 0; i < 1000; i++) {
      const n = anyMagnitude();
      const k = below(25);
      await check(`perm(${n}, ${k})`, k > n ? 0n : fallingProduct(n, k));
    }
    for (let i = 0; i < 500; i++) {
      const [a, b] = [anyMagnitude(), anyMagnitude()].map(x => (random() < 0.5 ? -x : x));
      const [x, y] = [BigInt(Math.abs(a)), BigInt(Math.abs(b))];
      const gcd = gcdOf(x, y);
      await check(`gcd(${a}, ${b})`, gcd);
      await check(`lcm(${a}, ${b})`, gcd === 0n ? 0n : (x / gcd) * y);
    }
  });
});

describe('math_financial 的期数、年限与现金流在入口限规模', () => {
  const financial = () => registered(registerFinancialTools);

  it.each([Number.POSITIVE_INFINITY, 1201, 0, 'x'])('等额本金的期数 %s：当场回错误', async periods => {
    const out = await callWithin(1000, financial(), {
      operation: 'loan_payment_principal',
      principal: 120000,
      rate: 0.05,
      periods,
    });
    expect(out.error).toBe('期数（月）取整后必须在 1 到 1200 之间');
  });

  // 期数为 0 时月供是本金除以 0，不是有限数，序列化成 null 当结果交回
  it.each([0, 0.4, -12, 'x'])('等额本息的期数 %s：当场回错误', async periods => {
    for (const rate of [0, 0.05]) {
      const out = await callWithin(1000, financial(), { operation: 'loan_payment', principal: 120000, rate, periods });
      expect(out).toEqual({ error: '期数（月）取整后必须至少为 1' });
    }
  });

  it.each([
    ['double_declining', Number.POSITIVE_INFINITY],
    ['double_declining', 101],
  ])('%s 折旧的年限 %s：当场回错误', async (method, usefulLife) => {
    const out = await callWithin(1000, financial(), {
      operation: 'depreciation',
      assetCost: 10000,
      salvageValue: 1000,
      usefulLife,
      method,
    });
    expect(out.error).toBe('使用年限取整后必须在 1 到 100 之间');
  });

  // npv 逐项累加，irr 每次迭代逐项走一遍、最多 1000 次：带 length 的对象让循环按 length 走（1e15 走不完），字符串按字符取项，
  // 不是有限数的项让结果成了 NaN 或无穷，交回 null
  it.each([
    ['npv', { length: 1e15 }],
    ['irr', { 0: -100, 1: 110, length: 1e15 }],
    ['npv', '-100,110'],
    ['npv', [-100, Number.POSITIVE_INFINITY]],
    ['irr', [-100, 'x']],
  ])('%s 的 cashflows %o：当场回错误', async (operation, cashflows) => {
    const out = await callWithin(1000, financial(), { operation, rate: 0.1, cashflows });
    expect(out).toEqual({ error: 'cashflows 必须是数组，最多 100000 项，每一项是有限数' });
  });

  // 这一组现金流第一步就把牛顿迭代的利率带到 -0.5 附近，后面的 0 项除以下溢成 0 的幂得 NaN，之后每次迭代都走满：
  // 项数不设上界时 100 万项要算三秒多
  const neverConverges = (length: number) => Array.from({ length }, (_, i) => [-1.405, 1][i] ?? 0);

  it.each(['npv', 'irr'])('%s 的 cashflows 超过 100000 项：当场回错误', async operation => {
    const out = await callWithin(1000, financial(), { operation, rate: 0.1, cashflows: neverConverges(100001) });
    expect(out).toEqual({ error: 'cashflows 必须是数组，最多 100000 项，每一项是有限数' });
  });

  it('irr 的 cashflows 正好 100000 项、迭代走满 1000 次：2 秒内算完', async () => {
    const out = await callWithin(2000, financial(), { operation: 'irr', cashflows: neverConverges(100000) });
    expect(out).toEqual({ error: '无法收敛计算 IRR' });
  });

  it('别的操作不用 cashflows，不查它：带着格式不对的 cashflows 照常算', async () => {
    const out = await callWithin(1000, financial(), {
      operation: 'compound_interest',
      principal: 100,
      rate: 0.12,
      periods: 1,
      periodsPerYear: 1,
      cashflows: 'x',
    });
    expect(out.futureValue).toBeCloseTo(112, 9);
  });

  // 导数一项 2 × 1e308 溢出成无穷，牛顿步长成了 0，迭代当场「收敛」在起点 0.1（正确约 61.8%）
  it('irr 的中间量溢出成无穷：回错误，不把起点当结果交回', async () => {
    const out = await callWithin(1000, financial(), { operation: 'irr', cashflows: [-1e308, 1e308, 1e308] });
    expect(out).toEqual({ error: '无法收敛计算 IRR' });
  });

  it.each([
    ['累加溢出', 0, [1e308, 1e308]],
    ['折现因子为 0', -1, [-100, 110]],
    ['rate 不是数', 'x', [-100, 110]],
  ])('npv %s：回错误，不交回 null', async (_, rate, cashflows) => {
    const out = await callWithin(1000, financial(), { operation: 'npv', rate, cashflows });
    expect(out).toEqual({ error: 'NPV 算出来不是有限数（数额溢出，或 rate 不是有效的数），算不出结果' });
  });

  it('上界以内照常算', async () => {
    const npv = await callWithin(1000, financial(), { operation: 'npv', rate: 0.1, cashflows: [-100, 110] });
    expect(npv.npv).toBeCloseTo(0, 9);
    const irr = await callWithin(1000, financial(), { operation: 'irr', cashflows: [-100, 110] });
    expect(irr.irr).toBeCloseTo(0.1, 9);
    const loan = await callWithin(1000, financial(), {
      operation: 'loan_payment_principal',
      principal: 120000,
      rate: 0.06,
      periods: 1200,
    });
    expect(loan.firstMonthPayment).toBeCloseTo(700, 6);
    const oneMonth = await callWithin(1000, financial(), {
      operation: 'loan_payment',
      principal: 120000,
      rate: 0.12,
      periods: 1,
    });
    expect(oneMonth.monthlyPayment).toBeCloseTo(121200, 6);
    const dep = await callWithin(1000, financial(), {
      operation: 'depreciation',
      assetCost: 10000,
      salvageValue: 0,
      usefulLife: 100,
      method: 'straight_line',
    });
    expect(dep.schedule).toHaveLength(100);
  });
});
