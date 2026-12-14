import { describe, expect, it } from 'vitest';
import { pluginDefinitionOf } from '../../packages/api-plugin-source/src/index.js';

describe('pluginDefinitionOf：模块的 default 是不是插件定义', () => {
  const apply = (): void => {};

  it('带非空 name 与 apply 的对象原样交回', () => {
    const definition = { name: 'p', apply };
    expect(pluginDefinitionOf({ default: definition })).toBe(definition);
  });

  it.each<[string, unknown]>([
    ['没有 default', {}],
    ['模块不是对象', null],
    ['default 是 null', { default: null }],
    ['default 是函数（函数自带 name 与 apply）', { default: function p() {} }],
    ['name 是空串', { default: { name: '', apply } }],
    ['name 不是字符串', { default: { name: 1, apply } }],
    ['apply 不是函数', { default: { name: 'p', apply: 1 } }],
  ])('%s：交回 null', (_label, mod) => {
    expect(pluginDefinitionOf(mod)).toBeNull();
  });

  it('name 只读一次：每次读出不同值的访问器按读到的那一次判', () => {
    const names = ['', 'p'];
    const definition = {
      get name() {
        return names.shift();
      },
      apply,
    };
    expect(pluginDefinitionOf({ default: definition })).toBeNull();
    expect(names).toEqual(['p']);
  });
});
