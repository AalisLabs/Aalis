import { describe, expect, it } from 'vitest';
import { toPluginCatalog } from '../../packages/create-aalis/src/cli.js';

// ════════════════════════════════════════════════════════════
// create-aalis — init 时 live 查 npm 的目录解析（官方/社区标注）
// ════════════════════════════════════════════════════════════

describe('toPluginCatalog（npm search → 插件目录）', () => {
  it('映射 name + @aalis scope 判官方', () => {
    const data = {
      objects: [
        { package: { keywords: ['aalis-plugin'], name: '@aalis/plugin-office', description: 'Office 文档' } },
        { package: { keywords: ['aalis-plugin'], name: 'someone-aalis-plugin-fun' } }, // 社区，无描述
      ],
    };
    expect(toPluginCatalog(data)).toEqual([
      { name: '@aalis/plugin-office', official: true },
      { name: 'someone-aalis-plugin-fun', official: false },
    ]);
  });

  it('空响应返回空数组（离线/失败降级安全）', () => {
    expect(toPluginCatalog({})).toEqual([]);
    expect(toPluginCatalog({ objects: [] })).toEqual([]);
  });

  it('剔除系统沙箱基建（不该单独可选），连同改名前的旧包', () => {
    const data = {
      objects: [
        { package: { keywords: ['aalis-plugin'], name: '@aalis/plugin-llm-openai', description: 'LLM' } },
        { package: { keywords: ['aalis-plugin'], name: '@aalis/plugin-sandbox-os', description: '系统沙箱' } },
        { package: { keywords: ['aalis-plugin'], name: '@aalis/plugin-code-sandbox-os', description: 'OS 沙箱' } },
        { package: { keywords: ['aalis-plugin'], name: '@aalis/plugin-mcp-client', description: 'MCP 客户端' } }, // 功能插件，保留
      ],
    };
    expect(toPluginCatalog(data).map(e => e.name)).toEqual(['@aalis/plugin-llm-openai', '@aalis/plugin-mcp-client']);
  });

  it('按条目的关键词确认插件身份，包名和检索条件不能代替关键词', () => {
    expect(
      toPluginCatalog({
        objects: [
          { package: { name: '@aalis/plugin-example' } },
          { package: { name: '@aalis/plugin-fake', keywords: ['aalis-plugin-other'] } },
          { package: { name: '@aalis/api-example', keywords: ['extra', 'aalis-plugin'] } },
        ],
      }),
    ).toEqual([{ name: '@aalis/api-example', official: true }]);
  });
});
