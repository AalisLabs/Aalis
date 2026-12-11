import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import { cloneConfigObject, sameConfigValue } from '../../packages/schema-config/src/index.js';

// ════════════════════════════════════════════════════════════
// @aalis/schema-config — 两个配置值是否相同
//
// 与配置的拷贝同一口径：纯对象与普通数组逐层比，其余的值（原始值、类的实例）只看是不是同一个值。
// 在纯对象、普通数组与原始值组成的值上，结果与 Node 的 isDeepStrictEqual 逐例相同（下面的随机对照）。
// ════════════════════════════════════════════════════════════

describe('sameConfigValue', () => {
  it.each([
    ['同一个原始值', 1, 1, true],
    ['NaN 与自己相同', Number.NaN, Number.NaN, true],
    ['+0 与 -0 不同', 0, -0, false],
    ['null 与 undefined 不同', null, undefined, false],
    ['数字与同形的字符串不同', 1, '1', false],
    ['键的次序不论', { a: 1, b: { c: [1, 2] } }, { b: { c: [1, 2] }, a: 1 }, true],
    ['多一个键', { a: 1 }, { a: 1, b: 2 }, false],
    ['键数相同、键名不同', { a: 1, b: undefined }, { a: 1, c: undefined }, false],
    ['值是 undefined 的键与没有这个键不同', { a: undefined }, {}, false],
    ['数组按位置比', [1, 2], [2, 1], false],
    ['数组长度不同', [1, 2], [1, 2, undefined], false],
    // biome-ignore lint/suspicious/noSparseArray: 要测的就是空位
    ['数组的空位按 undefined', [, 1], [undefined, 1], true],
    ['数组与下标同名的对象不同', [1], { 0: 1 }, false],
    ['空数组与空对象不同', [], {}, false],
    ['对象与 null 不同', {}, null, false],
    ['嵌套处的差别', { a: [{ b: 1 }] }, { a: [{ b: 2 }] }, false],
    ['没有原型的对象与普通对象内容相同即相同', Object.assign(Object.create(null), { a: 1 }), { a: 1 }, true],
  ])('%s', (_label, a, b, expected) => {
    expect(sameConfigValue(a, b)).toBe(expected);
    expect(sameConfigValue(b, a)).toBe(expected);
  });

  it('类的实例只看是不是同一个：内容一样的两个不同，同一个相同', () => {
    class Sub extends Array<number> {}
    const pairs: Array<() => unknown> = [
      () => new Date(0),
      () => new Set([1]),
      () => new Map([[1, 2]]),
      () => new Uint8Array([1, 2]),
      () => Sub.from([1, 2]),
      () => /a/,
    ];
    for (const make of pairs) {
      const one = make();
      expect(sameConfigValue({ at: one }, { at: one })).toBe(true);
      expect(sameConfigValue({ at: one }, { at: make() })).toBe(false);
    }
    // 与自有可枚举键相同的纯对象、普通数组也不同
    for (const [instance, plain] of [
      [new Date(0), {}],
      [Sub.from([1, 2]), [1, 2]],
      [Object.assign(new (class Box {})(), { a: 1 }), { a: 1 }],
    ]) {
      expect(sameConfigValue(instance, plain)).toBe(false);
      expect(sameConfigValue(plain, instance)).toBe(false);
    }
  });

  it('拷贝出来的一份与原件相同', () => {
    const date = new Date(0);
    const source = { a: [1, { b: Number.NaN, c: -0 }], d: { e: undefined, f: date }, g: null };
    expect(sameConfigValue(cloneConfigObject(source), source)).toBe(true);
  });

  it('纯对象、普通数组与原始值组成的值上，与 isDeepStrictEqual 逐例相同', () => {
    // 固定种子的伪随机数：失败时可复现
    let seed = 0x5eed;
    const random = (): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
    const LEAVES = [0, -0, 1, Number.NaN, Number.POSITIVE_INFINITY, '', 'a', '1', true, false, null, undefined, 10n];
    const KEYS = ['a', 'b', 'c', 'd'];
    /** 已造出的容器：再引用它们就得到共享而无环的结构 */
    const made: unknown[] = [];
    const value = (depth: number): unknown => {
      const roll = random();
      if (depth === 0 || roll < 0.35) return pick(LEAVES);
      if (roll < 0.45 && made.length > 0) return pick(made);
      const out: unknown =
        roll < 0.7
          ? Array.from({ length: Math.floor(random() * 4) }, () => value(depth - 1))
          : Object.fromEntries(
              KEYS.filter(() => random() < 0.5)
                .sort(() => random() - 0.5)
                .map(key => [key, value(depth - 1)]),
            );
      made.push(out);
      return out;
    };
    /** 照抄一份，路上按小概率改一处：多数成对的值相同或只差一处 */
    const variant = (input: unknown): unknown => {
      if (random() < 0.04) return value(1);
      if (Array.isArray(input)) {
        const items = input.map(variant);
        if (random() < 0.05) items.pop();
        return items;
      }
      if (typeof input !== 'object' || input === null) return input;
      const entries = Object.entries(input).map(([key, item]) => [key, variant(item)] as const);
      if (random() < 0.05) entries.pop();
      return Object.fromEntries(entries.sort(() => random() - 0.5));
    };
    let same = 0;
    const ROUNDS = 20_000;
    for (let i = 0; i < ROUNDS; i += 1) {
      const a = value(4);
      const b = random() < 0.85 ? variant(a) : value(4);
      const expected = isDeepStrictEqual(a, b);
      if (sameConfigValue(a, b) !== expected || sameConfigValue(b, a) !== expected) {
        throw new Error(`第 ${i} 对不一致（isDeepStrictEqual 为 ${expected}）`);
      }
      if (expected) same += 1;
    }
    // 两种结果都要有足够多的样本，对照才有分辨力
    expect(same).toBeGreaterThan(ROUNDS / 10);
    expect(ROUNDS - same).toBeGreaterThan(ROUNDS / 10);
  });
});
