import type { BoundTools } from '@aalis/api-tools';
import { gcd } from '../lib/expression.js';

type IntegerParam = 'n' | 'k' | 'm' | 'start' | 'end' | 'numbers';

/**
 * 这种运算用到的、取整后须是安全整数的参数（numbers 查的是各项），入口只查这些：用不到的参数不影响结果，查了会拒掉原本能算的
 * 调用。gcd、lcm 给了 numbers 时只用它，没给时用 n、k；primes_in_range 没给 end 时拿 n 当 end。
 * 须是安全整数：Infinity 与 NaN（不是数字的字符串）让扩展欧几里得（模逆元）永不结束，让别的运算交回不对的结果或报出与参数
 * 对不上的错；超出安全整数的数加 1 不再变大，区间筛分不出相邻的整数。超出安全整数的数经 JSON 传进来时也不一定是调用方写的那个数
 * （相邻的几个整数取出来是同一个值），这里分不出，模幂、最大公约数、最小公倍数照算会把不是原题的结果当成功交回，所以能精确表示的
 * 大数（如 1e18）也一并拒绝。
 */
function integerParams(op: string, args: Record<string, unknown>): readonly IntegerParam[] {
  switch (op) {
    case 'gcd':
    case 'lcm':
      return args.numbers != null ? ['numbers'] : ['n', 'k'];
    case 'primes_in_range':
      return ['start', args.end != null ? 'end' : 'n'];
    case 'combination':
    case 'permutation':
      return ['n', 'k'];
    case 'mod_pow':
      return ['n', 'k', 'm'];
    case 'mod_inverse':
      return ['n', 'm'];
    case 'is_prime':
    case 'prime_factors':
    case 'nth_prime':
    case 'fibonacci':
    case 'factorial':
    case 'euler_totient':
    case 'is_perfect':
    case 'divisors':
    case 'digital_root':
      return ['n'];
    default:
      return [];
  }
}

/**
 * 最小公倍数、阶乘、组合数、排列数的结果上限：浮点能表示的最大值。这几种用整数运算算出精确值，能算的范围仍以浮点能表示的为界，
 * 超过它回错误（阶乘因此最大 170!）。上限也限住了计算量：结果不超过 1024 位，阶乘、组合数、排列数的循环走不到 1030 步就超出
 */
const MAX_RESULT = BigInt(Number.MAX_VALUE);

/** 超过 MAX_RESULT 即抛错，由处理函数的 catch 转成 error 返回 */
function capped(value: bigint): bigint {
  if (value > MAX_RESULT) throw new Error(`结果大于 ${Number.MAX_VALUE}，超出可算的范围`);
  return value;
}

export function registerNumberTheoryTools(tools: BoundTools): void {
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'math_number_theory',
        description:
          '数论与组合数学工具。支持: gcd(最大公约数)、lcm(最小公倍数)、is_prime(素数判断)、prime_factors(质因数分解)、nth_prime(第n个素数)、primes_in_range(范围内素数)、fibonacci(斐波那契数)、factorial(阶乘)、combination(组合数C(n,k))、permutation(排列数P(n,k))、mod_pow(模幂运算)、mod_inverse(模逆元)、euler_totient(欧拉函数)、is_perfect(完全数判断)、divisors(因数列表)、digital_root(数字根)。lcm、factorial、combination、permutation、fibonacci、mod_pow 的结果是十进制字符串（精确值）；lcm、factorial、combination、permutation 的结果大于 1.7976931348623157e308 时报错（阶乘最大 170!）',
        parameters: {
          type: 'object',
          properties: {
            operation: {
              type: 'string',
              description: '操作类型',
            },
            n: { type: 'number', description: '主参数' },
            k: { type: 'number', description: '辅助参数' },
            m: { type: 'number', description: '模数（用于 mod_pow、mod_inverse）' },
            start: { type: 'number', description: '范围起始（用于 primes_in_range）' },
            end: { type: 'number', description: '范围结束（用于 primes_in_range）' },
            numbers: {
              type: 'array',
              items: { type: 'number' },
              description: '数字列表（用于多数 gcd/lcm）',
            },
          },
          required: ['operation'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    handler: async args => {
      try {
        const op = String(args.operation);
        const safe = (value: unknown) => Number.isSafeInteger(Math.round(Number(value)));
        for (const key of integerParams(op, args)) {
          const value = args[key];
          if (key === 'numbers') {
            // 执行器不按声明查类型：不是数组的（带 length 的对象、字符串）下面照样按 length 走循环、按下标取项，绕过逐项的检查
            if (!Array.isArray(value)) return JSON.stringify({ error: 'numbers 必须是数组' });
            if (!value.every(safe)) {
              return JSON.stringify({
                error: `numbers 的每一项必须是有限数，取整后绝对值不超过 ${Number.MAX_SAFE_INTEGER}`,
              });
            }
          } else if (value != null && !safe(value)) {
            return JSON.stringify({ error: `${key} 必须是有限数，取整后绝对值不超过 ${Number.MAX_SAFE_INTEGER}` });
          }
        }
        // n、k、m 回显调用方给的值。各运算先规整（取整；阶乘不取整，收到小数报错），再拿规整后的值查范围、计算，查的与算的是同一个数
        const n = Number(args.n ?? 0);
        const k = Number(args.k ?? 0);
        const m = Number(args.m ?? 0);

        switch (op) {
          case 'gcd': {
            const nums = (args.numbers as number[]) ?? [n, k];
            if (nums.length < 2) return JSON.stringify({ error: '至少需要 2 个数字' });
            let result = nums[0];
            for (let i = 1; i < nums.length; i++) result = gcd(result, nums[i]);
            return JSON.stringify({ gcd: result });
          }
          case 'lcm': {
            const nums = (args.numbers as number[]) ?? [n, k];
            if (nums.length < 2) return JSON.stringify({ error: '至少需要 2 个数字' });
            return JSON.stringify({ lcm: lcm(nums).toString() });
          }
          case 'is_prime':
            return JSON.stringify({ n, isPrime: isPrime(Math.round(n)) });
          case 'prime_factors':
            return JSON.stringify({ n, factors: primeFactors(Math.round(n)) });
          case 'nth_prime': {
            const index = Math.round(n);
            if (index < 1 || index > 100000) return JSON.stringify({ error: 'n 应在 1-100000 之间' });
            return JSON.stringify({ n, prime: nthPrime(index) });
          }
          case 'primes_in_range': {
            const start = Math.round(Number(args.start ?? 2));
            const end = Math.round(Number(args.end ?? n));
            if (end - start > 1000000) return JSON.stringify({ error: '范围过大（最大 1000000）' });
            return JSON.stringify({ start, end, primes: sieve(start, end) });
          }
          case 'fibonacci': {
            const index = Math.round(n);
            if (index < 0 || index > 1000) return JSON.stringify({ error: 'n 应在 0-1000 之间' });
            return JSON.stringify({ n, fibonacci: fibonacci(index) });
          }
          case 'factorial':
            return JSON.stringify({ n, factorial: factorial(n).toString() });
          case 'combination':
            return JSON.stringify({ n, k, result: combination(Math.round(n), Math.round(k)).toString() });
          case 'permutation':
            return JSON.stringify({ n, k, result: permutation(Math.round(n), Math.round(k)).toString() });
          case 'mod_pow': {
            const modulus = BigInt(Math.round(m));
            if (modulus <= 0n) return JSON.stringify({ error: '模数 m 必须为正整数' });
            let base = BigInt(Math.round(n));
            let exponent = BigInt(Math.round(k));
            if (exponent < 0n) {
              // n^k = (n 的逆元)^(−k)；没有逆元时负指数的幂没有定义
              const inv = modInverse(base, modulus);
              if (inv === null) return JSON.stringify({ error: `${n} 在模 ${m} 下无逆元，指数不能为负` });
              [base, exponent] = [inv, -exponent];
            }
            return JSON.stringify({
              base: n,
              exponent: k,
              modulus: m,
              result: modPow(base, exponent, modulus).toString(),
            });
          }
          case 'mod_inverse': {
            const modulus = BigInt(Math.round(m));
            if (modulus <= 0n) return JSON.stringify({ error: '模数 m 必须为正整数' });
            const inv = modInverse(BigInt(Math.round(n)), modulus);
            if (inv === null) return JSON.stringify({ error: `${n} 在模 ${m} 下无逆元` });
            // 逆元小于模数，模数在安全整数以内，转回浮点精确
            return JSON.stringify({ n, modulus: m, inverse: Number(inv) });
          }
          case 'euler_totient':
            return JSON.stringify({ n, totient: eulerTotient(Math.round(n)) });
          case 'is_perfect':
            return JSON.stringify({ n, isPerfect: isPerfect(Math.round(n)) });
          case 'divisors':
            return JSON.stringify({ n, divisors: divisors(Math.round(n)) });
          case 'digital_root':
            return JSON.stringify({ n, digitalRoot: digitalRoot(Math.round(n)) });
          default:
            return JSON.stringify({ error: `未知操作: ${op}` });
        }
      } catch (err: unknown) {
        return JSON.stringify({ error: (err as Error).message });
      }
    },
  });
}

// ===== 数论辅助函数 =====

/**
 * 前 12 个素数：先拿它们试除，也是 Miller–Rabin 的底数。以它们为底的 Miller–Rabin 对 3.18×10^23 以内的数是确定的，
 * 入口把参数限在安全整数以内，都在这个范围里
 */
const SMALL_PRIMES = [2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37];

/** 小素数试除，余下的用确定性 Miller–Rabin；乘积超过 2^53，乘模用 BigInt */
function isPrime(n: number): boolean {
  if (n < 2) return false;
  for (const p of SMALL_PRIMES) if (n % p === 0) return n === p;
  const big = BigInt(n);
  let d = big - 1n;
  let s = 0;
  while (d % 2n === 0n) {
    d /= 2n;
    s++;
  }
  return SMALL_PRIMES.every(p => {
    let x = modPow(BigInt(p), d, big);
    if (x === 1n || x === big - 1n) return true;
    for (let i = 1; i < s; i++) {
      x = (x * x) % big;
      if (x === big - 1n) return true;
    }
    return false;
  });
}

/** 素因子分解，素因子从小到大：小素数试除，余下的合数用 Pollard rho 拆开，拆出的部分是素数就记下，否则再拆 */
function primeFactors(n: number): { factor: number; count: number }[] {
  n = Math.abs(n);
  if (n < 2) return [];
  const counts = new Map<number, number>();
  const add = (p: number) => counts.set(p, (counts.get(p) ?? 0) + 1);
  for (const p of SMALL_PRIMES) {
    for (; n % p === 0; n /= p) add(p);
  }
  const split = (m: number): void => {
    if (m === 1) return;
    if (isPrime(m)) {
      add(m);
      return;
    }
    const d = Number(rhoFactor(BigInt(m)));
    split(d);
    split(m / d);
  };
  split(n);
  return [...counts].sort(([a], [b]) => a - b).map(([factor, count]) => ({ factor, count }));
}

/** Pollard rho 每攒这么多步的差求一次 gcd：gcd 比一步乘模贵得多 */
const RHO_BATCH = 128;

/**
 * 合数 n（没有 37 以内的因子）的一个非平凡因子：Pollard rho，迭代 x² + c，用 Brent 的找环法。一批里攒到了 n 的全部因子
 * （gcd 为 n）时从这一批开头逐步重走，取第一个大于 1 的 gcd；它仍是 n（模 n 本身成环）才换下一个 c
 */
function rhoFactor(n: bigint): bigint {
  for (let c = 1n; ; c++) {
    const next = (v: bigint) => (v * v + c) % n;
    let x = 2n;
    let y = 2n;
    let ys = 2n;
    let q = 1n;
    let g = 1n;
    for (let r = 1; g === 1n; r *= 2) {
      x = y;
      for (let i = 0; i < r; i++) y = next(y);
      for (let done = 0; done < r && g === 1n; done += RHO_BATCH) {
        ys = y;
        for (let i = 0; i < Math.min(RHO_BATCH, r - done); i++) {
          y = next(y);
          q = (q * (x > y ? x - y : y - x)) % n;
        }
        g = gcdBig(q, n);
      }
    }
    if (g === n) {
      do {
        ys = next(ys);
        g = gcdBig(x > ys ? x - ys : ys - x, n);
      } while (g === 1n);
    }
    if (g !== n) return g;
  }
}

function gcdBig(a: bigint, b: bigint): bigint {
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}

/** 第 n 个素数（n ≥ 1）：n ≥ 6 时小于 n(ln n + ln ln n)，n < 6 时不超过 11，筛到这个上界取第 n 个 */
function nthPrime(n: number): number {
  const bound = n < 6 ? 11 : Math.ceil(n * (Math.log(n) + Math.log(Math.log(n))));
  return sieve(2, bound)[n - 1];
}

/** [start, end] 里的素数，分段筛：先筛出 √end 以内的素数，再在区间上划掉它们的倍数。区间宽由调用方限住 */
function sieve(start: number, end: number): number[] {
  start = Math.max(start, 2);
  if (end < start) return [];
  // Math.sqrt 正确舍入，取整后不小于真正的 ⌊√end⌋，至多大 1：多出的那个数平方大于 end，划不到区间里
  const root = Math.floor(Math.sqrt(end));
  const base = oddCompositesUpTo(root);
  const composite = new Uint8Array(end - start + 1);
  // 从区间里 p 的第一个倍数与 p² 中较大的一个起划：p 本身不划，小于 p² 的倍数有更小的因子
  const strike = (p: number) => {
    for (let i = Math.max((p - (start % p)) % p, p * p - start); i < composite.length; i += p) composite[i] = 1;
  };
  strike(2);
  for (let p = 3; p <= root; p += 2) if (!isOddComposite(base, p)) strike(p);
  const primes: number[] = [];
  for (let i = 0; i < composite.length; i++) if (!composite[i]) primes.push(start + i);
  return primes;
}

/** 3 到 limit 的奇数里哪些是合数：只记奇数、每数一位（奇数 p 记在第 ⌊p/2⌋ 位），limit 约 9.5×10^7 时约 6 MB */
function oddCompositesUpTo(limit: number): Uint8Array {
  const size = (limit + 1) >> 1;
  const bits = new Uint8Array((size + 7) >> 3);
  for (let p = 3; p * p <= limit; p += 2) {
    if (isOddComposite(bits, p)) continue;
    for (let i = (p * p) >> 1; i < size; i += p) bits[i >> 3] |= 1 << (i & 7);
  }
  return bits;
}

function isOddComposite(bits: Uint8Array, p: number): boolean {
  return (bits[p >> 4] & (1 << ((p >> 1) & 7))) !== 0;
}

function fibonacci(n: number): string {
  if (n <= 1) return String(n);
  let a = BigInt(0),
    b = BigInt(1);
  for (let i = 2; i <= n; i++) {
    [a, b] = [b, a + b];
  }
  return b.toString();
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  if (mod === 1n) return 0n;
  let result = 1n;
  base = ((base % mod) + mod) % mod;
  while (exp > 0n) {
    if (exp % 2n === 1n) result = (result * base) % mod;
    exp >>= 1n;
    base = (base * base) % mod;
  }
  return result;
}

/**
 * a 在模 m（m ≥ 1）下的逆元，取在 [0, m) 里；a 与 m 不互素时为 null。扩展欧几里得用 BigInt 算：用浮点算时，安全整数以内的
 * a、m 也会让商乘余数、系数加模数超过 2^53 而舍入。a 先规整到 [0, m)：这样余数都不为负，BigInt 除法的向零取整与向下取整
 * 相同，最后剩下的公约数也不会是负数
 */
function modInverse(a: bigint, m: bigint): bigint | null {
  let [old_r, r] = [((a % m) + m) % m, m];
  let [old_s, s] = [1n, 0n];
  while (r !== 0n) {
    const q = old_r / r;
    [old_r, r] = [r, old_r - q * r];
    [old_s, s] = [s, old_s - q * s];
  }
  if (old_r !== 1n) return null; // gcd != 1
  return ((old_s % m) + m) % m;
}

/** 由分解算：φ(n) = ∏ p^(e−1)(p − 1)。中间的积都不超过 n，浮点算得精确 */
function eulerTotient(n: number): number {
  if (n <= 0) return 0;
  let result = 1;
  for (const { factor, count } of primeFactors(n)) {
    result *= factor - 1;
    for (let i = 1; i < count; i++) result *= factor;
  }
  return result;
}

/** 因数和等于 2n 的是完全数。因数和由分解算，可能超过 2^53，用 BigInt；n ≤ 0 时因数和至少为 1、大于 2n，判否 */
function isPerfect(n: number): boolean {
  let sum = 1n;
  for (const { factor, count } of primeFactors(n)) {
    let power = 1n;
    let term = 1n;
    for (let i = 0; i < count; i++) {
      power *= BigInt(factor);
      term += power;
    }
    sum *= term;
  }
  return sum === 2n * BigInt(n);
}

/** 由分解组合出各素因子的幂再排序；因数都不超过 n，浮点算得精确 */
function divisors(n: number): number[] {
  if (n === 0) return [];
  let result = [1];
  for (const { factor, count } of primeFactors(n)) {
    const powers = [1];
    for (let i = 0; i < count; i++) powers.push(powers[i] * factor);
    result = result.flatMap(d => powers.map(power => d * power));
  }
  return result.sort((a, b) => a - b);
}

function digitalRoot(n: number): number {
  n = Math.abs(n);
  if (n === 0) return 0;
  return 1 + ((n - 1) % 9);
}

// ===== 精确的整数运算：结果超过 MAX_RESULT 即停 =====

function factorial(n: number): bigint {
  if (n < 0 || !Number.isInteger(n)) throw new Error('阶乘仅支持非负整数');
  let result = 1n;
  for (let i = 2; i <= n; i++) result = capped(result * BigInt(i));
  return result;
}

/** k 换成 min(k, n − k) 后第 i 步得 C(n, i)，逐步增大，中间结果超出上限时最终结果也超出 */
function combination(n: number, k: number): bigint {
  if (k < 0 || k > n) return 0n;
  k = Math.min(k, n - k);
  let result = 1n;
  for (let i = 1; i <= k; i++) result = capped((result * BigInt(n - i + 1)) / BigInt(i));
  return result;
}

/** 逐个乘上 n、n − 1、…、n − k + 1（都不小于 1），逐步增大 */
function permutation(n: number, k: number): bigint {
  if (k < 0 || k > n) return 0n;
  let result = 1n;
  for (let i = 0; i < k; i++) result = capped(result * BigInt(n - i));
  return result;
}

/** 各项取整、取绝对值后的最小公倍数，有 0 时为 0；不含 0 时逐项增大 */
function lcm(numbers: number[]): bigint {
  const values = numbers.map(x => BigInt(Math.abs(Math.round(x))));
  if (values.includes(0n)) return 0n;
  return values.reduce((acc, v) => capped((acc / gcdBig(acc, v)) * v), 1n);
}
