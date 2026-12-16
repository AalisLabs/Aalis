import { describe, expect, it } from 'vitest';
import { toPluginCatalog } from '../../packages/create-aalis/src/cli.js';

describe('full 档的插件目录', () => {
  const plugin = (name: string) => ({ package: { name, keywords: ['aalis-plugin'] } });

  it('只保留官方作用域里的插件名，顺序与检索结果一致', () => {
    expect(
      toPluginCatalog([
        plugin('@aalis/plugin-z'),
        plugin('community'),
        plugin('@example/plugin-a'),
        plugin('@aalis/plugin-a'),
      ]),
    ).toEqual(['@aalis/plugin-z', '@aalis/plugin-a']);
  });

  it('检索成功但没有结果时返回空数组', () => {
    expect(toPluginCatalog([])).toEqual([]);
  });

  it('排除随模板安装的系统沙箱包', () => {
    expect(
      toPluginCatalog([
        plugin('@aalis/plugin-sandbox-os'),
        plugin('@aalis/plugin-code-sandbox-os'),
        plugin('@aalis/plugin-mcp-client'),
      ]),
    ).toEqual(['@aalis/plugin-mcp-client']);
  });

  it('按条目的关键词确认插件身份，包名和检索条件不能代替关键词', () => {
    expect(
      toPluginCatalog([
        { package: { name: '@aalis/plugin-example' } },
        { package: { name: '@aalis/plugin-fake', keywords: ['aalis-plugin-other'] } },
        { package: { name: '@aalis/api-example', keywords: ['extra', 'aalis-plugin'] } },
      ]),
    ).toEqual(['@aalis/api-example']);
  });
});
