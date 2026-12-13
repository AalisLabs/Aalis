import { describe, expect, it } from 'vitest';
import { cloneConfigValue, ownConfigObject } from '../../packages/schema-config/src/index.js';

// ════════════════════════════════════════════════════════════
// @aalis/schema-config — 配置的值域与拷贝
//
// 配置只收纯数据：null、布尔、字符串、有限数，以及逐层都是纯数据的纯对象与普通数组。
// 收下的逐层拷成新的一份；别的值抛错，报错点名位置与种类、不带值。
// ════════════════════════════════════════════════════════════

class Box {
  secret = 'sk-PLACEHOLDER';
}
class Sub extends Array<number> {}

/** depth 层的纯对象，键都是 a，最里面是 leaf */
function objects(depth: number, leaf: unknown = 1): unknown {
  let value = leaf;
  for (let i = 0; i < depth; i++) value = { a: value };
  return value;
}
/** depth 层的普通数组，最里面是 'x' */
function arrays(depth: number): unknown {
  let value: unknown = 'x';
  for (let i = 0; i < depth; i++) value = [value];
  return value;
}
/** n 个 a 用点接成的位置 */
const keys = (n: number): string => Array.from({ length: n }, () => 'a').join('.');
const tooDeep = (at: string) => new Error(`The config value at "${at}" is nested deeper than 64 levels`);

describe('cloneConfigValue：收下的', () => {
  it('原始值原样交回', () => {
    for (const value of [null, true, false, '', 'a', 0, -0, 1.5, -3, Number.MAX_VALUE]) {
      expect(Object.is(cloneConfigValue(value), value)).toBe(true);
    }
  });

  it('纯对象与普通数组逐层拷成新的一份：内容相同，各层都不是原来那个', () => {
    const source = { a: [1, { b: 'x' }], c: { d: null, e: [] }, f: Object.assign(Object.create(null), { g: true }) };
    const copy = cloneConfigValue(source) as typeof source;
    expect(copy).toEqual({ a: [1, { b: 'x' }], c: { d: null, e: [] }, f: { g: true } });
    expect(copy).not.toBe(source);
    expect(copy.a).not.toBe(source.a);
    expect(copy.a[1]).not.toBe(source.a[1]);
    expect(copy.c.e).not.toBe(source.c.e);
    expect(Object.getPrototypeOf(copy.f)).toBe(Object.prototype);
  });

  it('对象里值是 undefined 的键当作没写：拷出来没有这个键', () => {
    const copy = cloneConfigValue({ a: 1, b: undefined, c: { d: undefined } }) as Record<string, unknown>;
    expect(Object.keys(copy)).toEqual(['a', 'c']);
    expect(Object.keys(copy.c as object)).toEqual([]);
  });

  it('共享而无环的引用照常拷成两份', () => {
    const shared = { k: 1 };
    const copy = cloneConfigValue({ x: shared, y: shared, rows: [shared, shared] }) as {
      x: unknown;
      y: unknown;
      rows: unknown[];
    };
    expect(copy).toEqual({ x: { k: 1 }, y: { k: 1 }, rows: [{ k: 1 }, { k: 1 }] });
    expect(copy.x).not.toBe(copy.y);
    expect(copy.rows[0]).not.toBe(copy.rows[1]);
  });
});

describe('cloneConfigValue：拒收的', () => {
  it.each<[string, () => unknown, string]>([
    ['Date', () => new Date(0), 'Date'],
    ['Map', () => new Map([['k', 'sk-PLACEHOLDER']]), 'Map'],
    ['Set', () => new Set(['sk-PLACEHOLDER']), 'Set'],
    ['字节数组', () => new Uint8Array([1, 2]), 'Uint8Array'],
    ['正则', () => /sk-PLACEHOLDER/, 'RegExp'],
    ['数组子类', () => Sub.from([1, 2]), 'Sub'],
    ['类实例', () => new Box(), 'Box'],
    ['函数', () => () => 'sk-PLACEHOLDER', 'function'],
    ['symbol', () => Symbol('sk-PLACEHOLDER'), 'symbol'],
    ['bigint', () => 10n, 'bigint'],
    ['NaN', () => Number.NaN, 'NaN'],
    ['Infinity', () => Number.POSITIVE_INFINITY, 'Infinity'],
    ['-Infinity', () => Number.NEGATIVE_INFINITY, '-Infinity'],
  ])('%s：在对象里、数组里、顶层都拒收，报错点名位置与种类', (_label, make, kind) => {
    expect(() => cloneConfigValue({ plugins: { p: { at: make() } } })).toThrow(
      `The config value at "plugins.p.at" is not plain data: ${kind}`,
    );
    expect(() => cloneConfigValue({ rows: ['ok', [make()]] })).toThrow(
      `The config value at "rows[1][0]" is not plain data: ${kind}`,
    );
    expect(() => cloneConfigValue(make())).toThrow(`The config value at "" is not plain data: ${kind}`);
  });

  it('数组里的 undefined 与空位拒收（数组的一个位置没有「没写」）；顶层的 undefined 也拒收', () => {
    expect(() => cloneConfigValue({ list: [1, undefined] })).toThrow(
      'The config value at "list[1]" is not plain data: undefined',
    );
    // biome-ignore lint/suspicious/noSparseArray: 要测的就是空位
    expect(() => cloneConfigValue({ list: [, 1] })).toThrow(
      'The config value at "list[0]" is not plain data: undefined',
    );
    expect(() => cloneConfigValue(undefined)).toThrow('The config value at "" is not plain data: undefined');
  });

  it('报错不带值：被拒的值与它旁边的值都不出现在报错里', () => {
    let message = '';
    try {
      cloneConfigValue({ apiKey: 'sk-PLACEHOLDER', box: new Box(), at: new Map([['k', 'sk-PLACEHOLDER']]) });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toBe('The config value at "box" is not plain data: Box');
  });

  it('报错的位置是出事的那一处：前面拷完的兄弟键不留在位置里；键用点接，下标写成 [i]', () => {
    expect(() => cloneConfigValue({ a: { deep: [1, 2] }, b: { c: 1, d: new Date(0) } })).toThrow(
      'The config value at "b.d" is not plain data: Date',
    );
    expect(() => cloneConfigValue([{ jobs: [{ ok: 1 }, { at: new Date(0) }] }])).toThrow(
      'The config value at "[0].jobs[1].at" is not plain data: Date',
    );
    // 键是空串时照样占一段：根上的空串键之后仍加点
    expect(() => cloneConfigValue({ '': { at: new Date(0) } })).toThrow(
      'The config value at ".at" is not plain data: Date',
    );
  });

  it('原型链上没有 constructor 的对象：种类写 object', () => {
    expect(() => cloneConfigValue({ odd: Object.create(Object.create(null)) })).toThrow(
      'The config value at "odd" is not plain data: object',
    );
  });

  it('成环的抛错，写明是环状引用，点名环在哪个位置上被发现', () => {
    const loop: Record<string, unknown> = { a: 1 };
    loop.self = loop;
    const list: unknown[] = [];
    list.push([list]);
    expect(() => cloneConfigValue(loop)).toThrow(new Error('The config value at "self" is a circular reference'));
    expect(() => cloneConfigValue({ list })).toThrow(
      new Error('The config value at "list[0][0]" is a circular reference'),
    );
  });

  it('不给 depth（这个值就是文档的根）时嵌套至多 64 层：一个纯对象或普通数组算一层，原始值不算；恰好 64 层收下，65 层拒收并点名第 65 层的位置', () => {
    expect(cloneConfigValue(objects(64))).toEqual(objects(64));
    expect(cloneConfigValue(arrays(64))).toEqual(arrays(64));
    expect(() => cloneConfigValue(objects(65))).toThrow(tooDeep(keys(64)));
    // 叶子是空对象时它自己也算一层
    expect(() => cloneConfigValue(objects(64, {}))).toThrow(tooDeep(keys(64)));
    expect(() => cloneConfigValue(arrays(65))).toThrow(tooDeep('[0]'.repeat(64)));
  });

  it('depth 是这个值在文档里上面已有的层数：上限按 depth 加值里的层数算，报错的位置照旧从这个值自己的根写起', () => {
    expect(cloneConfigValue(objects(62), 2)).toEqual(objects(62));
    expect(() => cloneConfigValue(objects(63), 2)).toThrow(tooDeep(keys(62)));
    expect(cloneConfigValue({ list: arrays(62) }, 1)).toEqual({ list: arrays(62) });
    expect(() => cloneConfigValue({ list: arrays(63) }, 1)).toThrow(tooDeep(`list${'[0]'.repeat(62)}`));
    // 原始值不算层：上面已满 64 层时仍收
    expect(cloneConfigValue('x', 64)).toBe('x');
    expect(() => cloneConfigValue({}, 64)).toThrow(tooDeep(''));
  });

  it('名叫 __proto__、constructor、prototype 的自有键不拷，它们的值也不看', () => {
    const input = JSON.parse(
      '{"__proto__":{"polluted":1},"constructor":1,"prototype":2,"ok":{"__proto__":3,"kept":4}}',
    );
    Object.defineProperty(input, 'constructor', { value: new Date(0), enumerable: true });
    expect(cloneConfigValue(input)).toEqual({ ok: { kept: 4 } });
  });
});

describe('ownConfigObject', () => {
  it('顶层须是纯对象：null、数组、原始值与类实例抛错', () => {
    for (const value of [null, undefined, [], 'a', 1, new Box(), new Date(0)]) {
      expect(() => ownConfigObject(value)).toThrow('A config must be a plain object');
    }
  });

  it('顶层是纯对象的照 cloneConfigValue 的规则拷：里层的非纯数据同样拒收，undefined 的键去掉', () => {
    expect(ownConfigObject({ a: undefined, b: [1] })).toEqual({ b: [1] });
    expect(() => ownConfigObject({ at: new Date(0) })).toThrow('The config value at "at" is not plain data: Date');
  });
});
