import { describe, expect, it } from 'vitest';
import { fingerprint } from '../../packages/schema-i18n/src/index.js';
import { originalFunctionNames, wireFunctionName } from '../../packages/schema-message/src/index.js';

/** 名字 length 个字符、前 60 个字符相同的工具名 */
const named = (length: number) => `zz_${'x'.repeat(57)}${String(length).padStart(length - 60, '_')}`;
/** 撞名时抛的错：带上交给它的三个名字 */
const clashError = ({ first, second, name }: { first: string; second: string; name: string }) =>
  new Error(`${first}|${second}|${name}`);
/** 只声明这几个名字、没有历史调用的请求 */
const declared = (names: string[]) => ({ tools: names.map(name => ({ function: { name } })), messages: [] });

describe.each([64, 128])('schema-message：发给模型服务的函数名（上限 %i）', limit => {
  /** 模型服务收的函数名：字母、数字、_ 与 -，1 至上限个字符 */
  const accepted = new RegExp(`^[A-Za-z0-9_-]{1,${limit}}$`);

  it('不超过上限、只含字母、数字、_ 与 - 的照旧；超过的发成前（上限减 9）个字符接 _ 与整个名字的指纹，共上限个字符', () => {
    const kept = [named(limit), 'zz_short', 'zz-short_2'];
    expect(kept.map(name => wireFunctionName(name, limit))).toEqual(kept);
    for (const name of [named(limit + 1), named(limit + 50)]) {
      expect(wireFunctionName(name, limit)).toBe(`${name.slice(0, limit - 9)}_${fingerprint(name)}`);
      expect(wireFunctionName(name, limit)).toHaveLength(limit);
    }
    expect(wireFunctionName(named(limit + 1), limit)).not.toBe(wireFunctionName(named(limit + 50), limit));
  });

  it('空的或含别的字符的名字：每个别的 UTF-16 码元换成 _，取前（上限减 9）个字符接 _ 与原名的指纹', () => {
    const cases: Array<[name: string, head: string]> = [
      ['weather.get', 'weather_get'],
      ['mcp srv/read', 'mcp_srv_read'],
      ['a:b', 'a_b'],
      ['查天气', '___'],
      ['a\u{1F600}b', 'a__b'],
      ['', ''],
      [`zz.${'x'.repeat(limit)}`, `zz_${'x'.repeat(limit - 12)}`],
    ];
    for (const [name, head] of cases) {
      expect(wireFunctionName(name, limit), JSON.stringify(name)).toBe(`${head}_${fingerprint(name)}`);
      expect(wireFunctionName(name, limit), JSON.stringify(name)).toMatch(accepted);
    }
    expect(wireFunctionName('a.b', limit)).not.toBe(wireFunctionName('a_b', limit));
  });

  it('按本次声明的名字换回原名，声明里没有的照旧', () => {
    const names = [named(limit), named(limit + 1), named(limit + 50), 'weather.get', ''];
    const original = originalFunctionNames(declared(names), limit, clashError);
    expect(names.map(name => original(wireFunctionName(name, limit)))).toEqual(names);
    expect(original('zz_made_up')).toBe('zz_made_up');
  });

  it('历史里助手调用过、这次没声明的名字同样换回原名', () => {
    const long = named(limit + 50);
    const original = originalFunctionNames(
      {
        tools: [{ function: { name: 'zz_other' } }],
        messages: [{}, { toolCalls: [{ function: { name: long } }, { function: { name: 'weather.get' } }] }, {}],
      },
      limit,
      clashError,
    );
    expect(original(wireFunctionName(long, limit))).toBe(long);
    expect(original(wireFunctionName('weather.get', limit))).toBe('weather.get');
    expect(original('zz_other')).toBe('zz_other');
  });

  it('两个不同的名字发出去是同一个写法：按 clash 交回的错抛出，带上两个原名与发出的写法；同一个名字声明两次不算', () => {
    const long = named(limit + 50);
    const wire = wireFunctionName(long, limit);
    expect(() => originalFunctionNames(declared([long, wire]), limit, clashError)).toThrow(`${long}|${wire}|${wire}`);
    expect(() => originalFunctionNames(declared([wire, long]), limit, clashError)).toThrow(`${wire}|${long}|${wire}`);
    expect(originalFunctionNames(declared([long, long]), limit, clashError)(wire)).toBe(long);
    const dotted = wireFunctionName('weather.get', limit);
    expect(() => originalFunctionNames(declared(['weather.get', dotted]), limit, clashError)).toThrow(
      `weather.get|${dotted}|${dotted}`,
    );
    const history = {
      tools: [{ function: { name: long } }],
      messages: [{ toolCalls: [{ function: { name: wire } }] }],
    };
    expect(() => originalFunctionNames(history, limit, clashError)).toThrow(`${long}|${wire}|${wire}`);
  });
});
