import { afterEach, describe, expect, it } from 'vitest';
import { media } from '../../packages/api-media/src/index.js';
import { type App, type PluginDefinition, provide } from '../../packages/core/src/index.js';
import customSkillsPlugin from '../../packages/plugin-custom-skills/src/index.js';
import customToolsPlugin from '../../packages/plugin-custom-tools/src/index.js';
import drawPlugin from '../../packages/plugin-draw/src/index.js';
import fileReaderPlugin from '../../packages/plugin-file-reader/src/index.js';
import imageGenerationPlugin from '../../packages/plugin-image-generation/src/index.js';
import imageSenderPlugin from '../../packages/plugin-image-sender/src/index.js';
import maimaiPlugin from '../../packages/plugin-maimai/src/index.js';
import mcpClientPlugin from '../../packages/plugin-mcp-client/src/index.js';
import mediaPlugin from '../../packages/plugin-media/src/index.js';
import memoryHistoryPlugin from '../../packages/plugin-memory-history/src/index.js';
import memoryVectorPlugin from '../../packages/plugin-memory-vector/src/index.js';
import officePlugin from '../../packages/plugin-office/src/index.js';
import okxPlugin from '../../packages/plugin-okx-trading/src/index.js';
import promptBudgetPlugin from '../../packages/plugin-prompt-budget/src/index.js';
import schedulerPlugin from '../../packages/plugin-scheduler/src/index.js';
import skillsPlugin from '../../packages/plugin-skills/src/index.js';
import subagentPlugin from '../../packages/plugin-subagent/src/index.js';
import todoListPlugin from '../../packages/plugin-todo-list/src/index.js';
import browserPlugin from '../../packages/plugin-tool-browser/src/index.js';
import mathPlugin from '../../packages/plugin-tool-math/src/index.js';
import toolOnebotPlugin from '../../packages/plugin-tool-onebot/src/index.js';
import sessionToolPlugin from '../../packages/plugin-tool-session/src/index.js';
import toolSystemPlugin from '../../packages/plugin-tool-system/src/index.js';
import userProfilePlugin from '../../packages/plugin-user-profile/src/index.js';
import userRelationPlugin from '../../packages/plugin-user-relation/src/index.js';
import websearchPlugin from '../../packages/plugin-websearch-serper/src/index.js';
import { isTextRef, resolveText, toSource } from '../../packages/schema-i18n/src/index.js';
import {
  type Around,
  memoryAndModel,
  onebotOnline,
  toolPlugins,
  vectorBackends,
  withLocalContent,
  withSkills,
} from '../fixtures/tool-plugins.js';

// ════════════════════════════════════════════════════════════
// 工具插件登记的每个分组都带给人看的一句概述（summary），是文字对象：WebUI 设置里分组选项按读者的语言显示它，description 照旧
// 只给模型。每个插件单独启动（夹具 tool-plugins），要凭据的插件给占位凭据。
// OKX 的概述按模拟盘与实盘分两句；mcp-client 按服务器桥接的分组也有，服务器是一启动就退出的 node 进程。
// tool-onebot 只在出现 OneBot 平台时登记，激活之后另登记一个 OneBot 平台的替身；user-profile 要记忆（内存实现）与对话模型（替身），
// todo-list 与 user-relation 只要记忆，同用这一份；custom-skills 要技能注册表与给得出本机路径的内容目录，custom-tools 要后者。
// ════════════════════════════════════════════════════════════

const plugins = toolPlugins();
afterEach(() => plugins.dispose());

const OKX = { apiKey: 'zz-key', secretKey: 'zz-secret', passphrase: 'zz-pass' };

const CASES: [string, PluginDefinition, string[], Record<string, unknown>?, Around?][] = [
  ['tool-system', toolSystemPlugin, ['system']],
  ['tool-browser', browserPlugin, ['browser']],
  ['tool-math', mathPlugin, ['math']],
  ['tool-session', sessionToolPlugin, ['session-history']],
  ['todo-list', todoListPlugin, ['todo'], {}, memoryAndModel],
  ['file-reader', fileReaderPlugin, ['received-files', 'file-reader']],
  ['media', mediaPlugin, ['media']],
  ['image-sender', imageSenderPlugin, ['send-files']],
  ['memory-history', memoryHistoryPlugin, ['session-history'], {}, memoryAndModel],
  ['memory-vector', memoryVectorPlugin, ['memory'], {}, vectorBackends],
  ['draw', drawPlugin, ['draw']],
  ['image-generation', imageGenerationPlugin, ['image-generation'], { apiKey: 'zz-key' }],
  ['office', officePlugin, ['office']],
  ['websearch-serper', websearchPlugin, ['search'], { apiKey: 'zz-key' }],
  ['okx-trading', okxPlugin, ['okx'], OKX],
  ['maimai', maimaiPlugin, ['maimai'], { developerToken: 'zz-token' }],
  [
    'mcp-client',
    mcpClientPlugin,
    ['mcp:zz', 'mcp:_meta'],
    { servers: [{ id: 'zz', command: process.execPath, args: ['-e', 'process.exit(3)'] }] },
  ],
  ['skills', skillsPlugin, ['skills']],
  ['custom-skills', customSkillsPlugin, ['skill-authoring'], {}, withSkills],
  ['custom-tools', customToolsPlugin, ['custom-tools', 'tool-authoring'], {}, withLocalContent],
  ['subagent', subagentPlugin, ['subagent', 'workflow']],
  ['scheduler', schedulerPlugin, ['scheduler']],
  ['tool-onebot', toolOnebotPlugin, ['onebot-daily', 'onebot-group', 'onebot-personal'], {}, onebotOnline],
  ['user-profile', userProfilePlugin, ['user-profile'], {}, memoryAndModel],
  ['user-relation', userRelationPlugin, ['user-relation'], {}, memoryAndModel],
];

/** 只启动这一个插件（宿主另做的见 around），交出它登记的分组 */
async function groupsOf(definition: PluginDefinition, config: Record<string, unknown> = {}, around: Around = {}) {
  const registry = await plugins.boot(definition, config, around);
  return registry.getGroups().filter(group => group.pluginName === definition.name);
}

describe('工具插件的分组带文字对象的概述', () => {
  it.each(CASES)('%s', async (_, definition, groups, config, around) => {
    const mine = await groupsOf(definition, config, around);
    expect(mine.map(group => [group.name, isTextRef(group.summary)])).toEqual(groups.map(name => [name, true]));
    for (const group of mine) {
      if (['skills', 'skill-authoring', 'workflow'].includes(group.name))
        expect(group.description).toBe(toSource(group.summary));
    }
  });

  it('默认开的几组：收发与查看会话里的文件与媒体、查长期记忆、没写分组的；删文件的那一组与别的插件的都不默认开', async () => {
    const withMedia: Around = {
      async before(app) {
        app.bind({ provide }).provide.use(media, {} as never);
      },
    };
    const byDefault: Record<string, string[]> = {};
    for (const [definition, around] of [
      [fileReaderPlugin],
      [mediaPlugin],
      [imageSenderPlugin, withMedia],
      [memoryVectorPlugin, vectorBackends],
      [promptBudgetPlugin],
    ] as [PluginDefinition, Around?][]) {
      const registry = await plugins.boot(definition, {}, around);
      for (const { name } of registry.defaultGroups()) {
        const found = registry.getAll().filter(tool => tool.groups.includes(name));
        if (found.length > 0) byDefault[name] = found.map(tool => tool.name);
      }
    }
    expect(byDefault).toEqual({
      'received-files': ['read_uploaded_file', 'list_uploaded_files'],
      media: ['analyze_image', 'transcribe_audio', 'update_image_description'],
      'send-files': ['preview_image', 'send_attachment'],
      memory: ['memory_recall'],
      other: ['prompt_budget_info'],
    });
    for (const [, definition, , config, around] of CASES) {
      if ([fileReaderPlugin, mediaPlugin, imageSenderPlugin, memoryVectorPlugin].includes(definition as never))
        continue;
      const open = (await groupsOf(definition, config, around)).filter(group => group.byDefault);
      expect(open, definition.name).toEqual([]);
    }
  });

  it('mcp-client 的元数据组、user-profile 与 user-relation：原文与英文都不以句号收尾，与其余各组一致', async () => {
    const summaries = [];
    for (const [id, name] of [
      ['mcp-client', 'mcp:_meta'],
      ['user-profile', 'user-profile'],
      ['user-relation', 'user-relation'],
    ]) {
      const found = CASES.find(([caseId]) => caseId === id);
      if (!found) throw new Error(`CASES 里没有 ${id}`);
      const [, definition, , config, around] = found;
      const group = (await groupsOf(definition, config, around)).find(g => g.name === name);
      if (!isTextRef(group?.summary)) throw new Error(`${name} 没有文字对象的概述`);
      summaries.push([toSource(group.summary), resolveText(group.summary, ['en'])]);
    }
    expect(summaries).toEqual([
      [
        '让 agent 列出和切换已配置的 MCP 服务器（不能新增/删除条目）',
        'Let the agent list configured MCP servers and turn them on or off (entries cannot be added or removed)',
      ],
      ['查询已经积累的某人事实档案', 'Look up the fact profile built up for a person'],
      [
        '查询用户关系图：跨类节点解析 / BFS 子图 / 任意节点最短路径 / 多类型筛选边 / 节点时间线',
        'Query the user relation graph: node resolution across kinds / BFS subgraphs / shortest paths between any nodes / edges filtered by type / node timelines',
      ],
    ]);
  });

  it('session-history 由 tool-session 与 memory-history 各登记一份，名字与说明相同：只列一个，停用哪一家都照样在', async () => {
    // tool-session 有三个工具，memory-history 有一个
    for (const [first, second, left] of [
      [sessionToolPlugin, memoryHistoryPlugin, 1],
      [memoryHistoryPlugin, sessionToolPlugin, 3],
    ] as const) {
      let app: App | undefined;
      const registry = await plugins.boot(
        first,
        {},
        {
          before: memoryAndModel.before,
          async after(booted) {
            app = booted;
            await booted.plugins.register(second, {});
          },
        },
      );
      const shown = () =>
        registry.getGroups().flatMap(({ name, label, summary, description }) => {
          if (name !== 'session-history') return [];
          if (!isTextRef(label) || !isTextRef(summary)) throw new Error('名字或概述不是文字对象');
          return [{ texts: [label, summary].flatMap(t => [toSource(t), resolveText(t, ['en'])]), description }];
        });
      const both = shown();
      expect(both).toHaveLength(1);
      expect(registry.getAll().filter(tool => tool.groups.includes('session-history'))).toHaveLength(4);
      await app?.plugins.disable(first.name);
      expect(registry.getAll().filter(tool => tool.groups.includes('session-history'))).toHaveLength(left);
      expect(shown(), `停用 ${first.name}`).toEqual(both);
    }
  });

  it('okx-trading：模拟盘与实盘各一句', async () => {
    const summaries = [];
    for (const demo of [true, false]) {
      const [group] = await groupsOf(okxPlugin, { ...OKX, demo });
      if (!isTextRef(group.summary)) throw new Error('OKX 的分组没有文字对象的概述');
      summaries.push([toSource(group.summary), resolveText(group.summary, ['en'])]);
    }
    expect(summaries).toEqual([
      [
        'OKX 虚拟币交易工具集（模拟盘），提供行情查询、账户管理、下单交易等功能',
        'OKX crypto trading tools (demo trading): market data, account management, order placement and more',
      ],
      [
        'OKX 虚拟币交易工具集（实盘），提供行情查询、账户管理、下单交易等功能',
        'OKX crypto trading tools (live trading): market data, account management, order placement and more',
      ],
    ]);
  });
});
