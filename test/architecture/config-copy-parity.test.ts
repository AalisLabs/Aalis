import { describe, expect, it } from 'vitest';
import { cloneConfigObject as cloneFromCore } from '../../packages/kernel/src/infrastructure/config-values.js';
import { cloneConfigObject as cloneFromSchema } from '../../packages/schema-config/src/index.js';

/**
 * core 与 schema-config 都不能依赖对方，拷贝规则只能各写一份。
 * 同一组夹具喂两边：值相等、引用行为一致，改一处漏改另一处会红。
 * 两边只差一处：schema-config 另外滤掉 __proto__ / constructor / prototype 键（宿主读写配置文档时用它），core 不挑键名。
 */
describe('core / schema-config 配置拷贝规则对齐', () => {
  it('同一夹具：toEqual，纯对象不同引用，Date / class 同引用', () => {
    class Token {
      constructor(readonly id: string) {}
    }
    const stamp = new Date('2020-01-01');
    const token = new Token('x');
    const fixture: Record<string, unknown> = { plain: { a: 1 }, nested: { inner: { b: 2 } }, list: [{ k: 'v' }] };
    fixture.stamp = stamp;
    fixture.token = token;

    const coreOut = cloneFromCore(fixture);
    const schemaOut = cloneFromSchema(fixture);

    expect(coreOut).toEqual(schemaOut);
    expect(coreOut).not.toBe(fixture);
    expect(schemaOut).not.toBe(fixture);
    expect(coreOut).not.toBe(schemaOut);

    const corePlain = coreOut.plain as { a: number };
    const schemaPlain = schemaOut.plain as { a: number };
    const fixturePlain = fixture.plain as { a: number };
    expect(corePlain).toEqual(fixturePlain);
    expect(corePlain).not.toBe(fixturePlain);
    expect(schemaPlain).not.toBe(fixturePlain);
    expect(corePlain).not.toBe(schemaPlain);

    const coreNested = (coreOut.nested as { inner: { b: number } }).inner;
    const schemaNested = (schemaOut.nested as { inner: { b: number } }).inner;
    const fixtureNested = (fixture.nested as { inner: { b: number } }).inner;
    expect(coreNested).toEqual(fixtureNested);
    expect(coreNested).not.toBe(fixtureNested);
    expect(schemaNested).not.toBe(fixtureNested);

    const coreList = coreOut.list as Array<{ k: string }>;
    const schemaList = schemaOut.list as Array<{ k: string }>;
    const fixtureList = fixture.list as Array<{ k: string }>;
    expect(coreList).toEqual(fixtureList);
    expect(coreList).not.toBe(fixtureList);
    expect(schemaList).not.toBe(fixtureList);
    expect(coreList[0]).not.toBe(fixtureList[0]);
    expect(schemaList[0]).not.toBe(fixtureList[0]);

    expect(coreOut.stamp).toBe(stamp);
    expect(schemaOut.stamp).toBe(stamp);
    expect(coreOut.token).toBe(token);
    expect(schemaOut.token).toBe(token);
  });

  it('只差一处：schema-config 滤掉 __proto__ / constructor / prototype 键，core 当普通键照拷；两边都不动原型', () => {
    // JSON / YAML 把 __proto__ 解成自有键，对象字面量做不到
    const fixture = JSON.parse(
      '{"ok":1,"__proto__":{"polluted":"yes"},"constructor":{"c":1},"rows":[[{"prototype":{"x":1},"__proto__":{"polluted":"yes"},"ok":2}]]}',
    ) as Record<string, unknown>;
    const cellOf = (out: Record<string, unknown>) => (out.rows as Array<Array<Record<string, unknown>>>)[0][0];
    const own = (from: object) => Object.getOwnPropertyDescriptor(from, '__proto__')?.value as object;

    const schemaOut = cloneFromSchema(fixture);
    expect(Object.keys(schemaOut).sort()).toEqual(['ok', 'rows']);
    expect(Object.keys(cellOf(schemaOut))).toEqual(['ok']);

    const coreOut = cloneFromCore(fixture);
    expect(Object.keys(coreOut).sort()).toEqual(['__proto__', 'constructor', 'ok', 'rows']);
    expect(Object.keys(cellOf(coreOut)).sort()).toEqual(['__proto__', 'ok', 'prototype']);
    expect(own(coreOut)).toEqual({ polluted: 'yes' });
    expect(own(coreOut)).not.toBe(own(fixture));

    for (const out of [schemaOut, coreOut, cellOf(schemaOut), cellOf(coreOut)]) {
      expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
      expect((out as { polluted?: unknown }).polluted).toBeUndefined();
    }
  });

  it('数组里的数组两边都拷开，共享无环的两边都拷成两份，环两边都拒收', () => {
    const row = [1, 2];
    const fixture = { matrix: [row], rows: [row, row] };
    for (const clone of [cloneFromCore, cloneFromSchema]) {
      const out = clone(fixture) as typeof fixture;
      expect(out).toEqual(fixture);
      expect(out.matrix[0]).not.toBe(row);
      expect(out.rows[0]).not.toBe(out.rows[1]);
    }
    const loop: unknown[] = [];
    loop.push(loop);
    const self: Record<string, unknown> = {};
    self.self = self;
    for (const clone of [cloneFromCore, cloneFromSchema]) {
      for (const cyclic of [{ loop }, self]) {
        expect(() => clone(cyclic)).toThrow();
        expect(() => clone(cyclic)).not.toThrow(RangeError);
      }
    }
  });

  it('最外层总是新建纯对象（null 抛错），数组子类按引用透传', () => {
    class Cfg {
      nested = { a: 1 };
    }
    class Tagged extends Array<number> {
      constructor(
        readonly tag: string,
        ...items: number[]
      ) {
        super(...items);
      }
    }
    const tagged = new Tagged('t', 1, 2);
    for (const clone of [cloneFromCore, cloneFromSchema]) {
      const instance = new Cfg();
      const out = clone(instance as unknown as Record<string, unknown>);
      expect(out).not.toBe(instance);
      expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
      expect(out.nested).not.toBe(instance.nested);
      expect(() => clone(null as unknown as Record<string, unknown>)).toThrow(TypeError);
      const kept = (clone({ tagged }) as { tagged: Tagged }).tagged;
      expect(kept).toBe(tagged);
      expect(kept.tag).toBe('t');
    }
  });

  it('值为 undefined 的键两边都照拷；改过原型的数组不算纯对象，两边都按引用透传', () => {
    const odd: unknown = Object.setPrototypeOf([1], Object.prototype);
    for (const clone of [cloneFromCore, cloneFromSchema]) {
      const out = clone({ gap: undefined, nested: { gap: undefined }, list: [undefined], odd });
      expect(Object.keys(out)).toEqual(['gap', 'nested', 'list', 'odd']);
      expect(Object.keys(out.nested as object)).toEqual(['gap']);
      expect(out.list).toEqual([undefined]);
      expect(out.odd).toBe(odd);
    }
  });

  it('原型为 null 的对象两边都按纯对象逐层拷，拷出来的是普通对象', () => {
    const inner = Object.assign(Object.create(null), { b: 2 });
    const bare = Object.assign(Object.create(null), { a: 1, inner });
    for (const clone of [cloneFromCore, cloneFromSchema]) {
      const out = clone({ bare }).bare as { a: number; inner: { b: number } };
      expect(out).toEqual({ a: 1, inner: { b: 2 } });
      expect(out).not.toBe(bare);
      expect(out.inner).not.toBe(inner);
      expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
      expect(Object.getPrototypeOf(out.inner)).toBe(Object.prototype);
    }
  });

  it('数组自己带 constructor（指向数组子类）：两边都拷成普通数组', () => {
    class Weird extends Array<number> {}
    const fixture = { list: Object.assign([1, 2], { constructor: Weird }) };
    for (const clone of [cloneFromCore, cloneFromSchema]) {
      const list = clone(fixture).list;
      expect(Object.getPrototypeOf(list)).toBe(Array.prototype);
      expect(list).toEqual([1, 2]);
    }
  });
});
