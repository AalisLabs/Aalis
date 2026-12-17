import { describe, expect, it } from 'vitest';
import { fingerprint } from '../../packages/schema-i18n/src/index.js';
import { originalFunctionNames, wireFunctionName } from '../../packages/schema-message/src/index.js';

/** 名字 length 个字符、前 60 个字符相同的工具名 */
const named = (length: number) => `zz_${'x'.repeat(57)}${String(length).padStart(length - 60, '_')}`;
/** 撞名时抛的错：带上交给它的三个名字 */
const clashError = ({ first, second, name }: { first: string; second: string; name: string }) =>
  new Error(`${first}|${second}|${name}`);

describe.each([64, 128])('schema-message：发给模型服务的函数名（上限 %i）', limit => {
  it('不超过上限的照旧；超过的发成前（上限减 9）个字符接 _ 与整个名字的指纹，共上限个字符', () => {
    expect([named(limit), 'zz_short'].map(name => wireFunctionName(name, limit))).toEqual([named(limit), 'zz_short']);
    for (const name of [named(limit + 1), named(limit + 50)]) {
      expect(wireFunctionName(name, limit)).toBe(`${name.slice(0, limit - 9)}_${fingerprint(name)}`);
      expect(wireFunctionName(name, limit)).toHaveLength(limit);
    }
    expect(wireFunctionName(named(limit + 1), limit)).not.toBe(wireFunctionName(named(limit + 50), limit));
  });

  it('按本次声明的名字换回原名，声明里没有的照旧', () => {
    const names = [named(limit), named(limit + 1), named(limit + 50)];
    const original = originalFunctionNames(names, limit, clashError);
    expect(names.map(name => original(wireFunctionName(name, limit)))).toEqual(names);
    expect(original('zz_made_up')).toBe('zz_made_up');
  });

  it('两个不同的名字发出去是同一个写法：按 clash 交回的错抛出，带上两个原名与发出的写法；同一个名字声明两次不算', () => {
    const long = named(limit + 50);
    const wire = wireFunctionName(long, limit);
    expect(() => originalFunctionNames([long, wire], limit, clashError)).toThrow(`${long}|${wire}|${wire}`);
    expect(() => originalFunctionNames([wire, long], limit, clashError)).toThrow(`${wire}|${long}|${wire}`);
    expect(originalFunctionNames([long, long], limit, clashError)(wire)).toBe(long);
  });
});
