import { afterEach, describe, expect, it } from 'vitest';
import type {} from '../../packages/api-agent/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { estimateTextTokens } from '../../packages/api-llm/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import { tokenPrefixLength } from '../../packages/plugin-agent/src/helpers.js';
import toolSearch from '../../packages/plugin-tool-search/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { defineTexts } from '../../packages/schema-i18n/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

const t = defineTexts({
  ns: '@zz/tool-search-catalog',
  language: 'zh-CN',
  source: { label: '翻译工具' } as const,
  locales: { en: { label: 'Translation tools' } },
});

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function world(showToolNames = true, firstGroupTools = 0, maxSearchResults = 10) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  // 工具注册表必需会话设置：替身，各会话没有自己的值
  await app.plugins.register(sessionValuesPlugin({}));
  await app.plugins.register(toolsPlugin);
  // 记住的个数不设上限：这里看的是搜索自己的分页
  await app.plugins.register(toolSearch, {
    maxDirectTools: 1,
    showToolNames,
    maxSearchResults,
    maxDiscoveredKeep: 0,
    stableDispatch: false,
  });
  const host = app.bind({ hooks, tools });
  const service = host.tools.use;
  if (firstGroupTools > 0) {
    service.registerGroup({ name: 'bulk', label: '庞大操作集', description: '包含许多不相干的后台操作' });
    for (let i = 0; i < firstGroupTools; i++) {
      service.register({
        groups: ['bulk'],
        definition: {
          type: 'function',
          function: {
            name: `bulk_operation_${String(i).padStart(3, '0')}`,
            description: '后台操作',
            parameters: { type: 'object', properties: {} },
          },
        },
        handler: async () => '{}',
      });
    }
  }
  service.registerGroup({ name: 'canvas', label: '画布创作', description: '按需求制作网页、图像和动画' });
  service.registerGroup({ name: 'billing', label: '账单结算', description: '核对并结清待付账单' });
  service.registerGroup({ name: 'secret', label: '私密管理', description: '处理受限资料' });
  for (const [name, description, groups] of [
    ['read_note', '读取 canvas_task 指令笔记', ['canvas']],
    ['canvas_status', '查看任务状态', ['canvas']],
    ['canvas_task', '提交制作任务', ['canvas']],
    ['billing_settle', '结清账单', ['billing']],
    ['bridge', '两组共用的工具', ['canvas', 'secret']],
    ['helper', '通用帮助', []],
  ] as const) {
    service.register({
      groups: [...groups],
      definition: {
        type: 'function',
        function: { name, description, parameters: { type: 'object', properties: {} } },
      },
      handler: async () => '{}',
    });
  }
  async function visible(groups: string[], messages: HookContextMap['agent:llm:before']['messages'] = []) {
    const data: HookContextMap['agent:llm:before'] = {
      messages,
      tools: service.getDefinitions({ selection: { groups, switches: {} } }),
      acceptsImages: false,
      sessionId: 'room-1',
    };
    await host.hooks.use.run('agent:llm:before', data, async () => {});
    return data.tools;
  }
  async function search(
    query: string,
    groups: string[],
    options: { limit?: number; offset?: number } = {},
    resultMaxTokens?: number,
  ) {
    const response = await service.execute(
      'search_tools',
      { query, ...options },
      toolRequest({ sessionId: 'room-1', selection: { groups, switches: {} }, resultMaxTokens }),
    );
    return JSON.parse(response.content) as Record<string, unknown> & {
      tools: Array<{ name: string }>;
      found: number;
      hint: string;
    };
  }
  return { visible, search, service };
}

describe('search_tools 可用能力目录', () => {
  it('只概括本轮已启用分组，组描述和组内工具名帮助发现能力，停用组不泄漏', async () => {
    const h = await world();
    const definitions = await h.visible(['canvas']);
    const catalog = definitions[0].function.description;
    expect(catalog).toContain('画布创作');
    expect(catalog).toContain('制作网页、图像和动画');
    expect(catalog).toContain('canvas_task');
    expect(catalog).not.toContain('账单结算');
    expect(catalog).not.toContain('billing_settle');
    expect(catalog).not.toContain('私密管理');
    expect((await h.search('画布创作', ['canvas'])).tools.map(tool => tool.name)).toContain('canvas_task');
    expect((await h.search('账单结算', ['canvas'])).tools).toEqual([]);
    expect((await h.search('私密管理', ['canvas'])).tools).toEqual([]);
  });

  it('相关工具只提示与搜到的同组的', async () => {
    const h = await world();
    expect((await h.search('结清账单', ['*'])).related).toBeUndefined();
    expect((await h.search('提交制作任务', ['*'])).related).toBe(
      '同组相关工具：read_note, canvas_status, bridge。如需使用，请先用 search_tools 激活。',
    );
  });

  it('按会话选的工具搜：单独关掉的搜不到，分组没开、单独开的搜得到并带参数表', async () => {
    const h = await world();
    const run = async (query: string, switches: Record<string, 'on' | 'off'>, groups: string[] = []) => {
      const request = toolRequest({ sessionId: 'room-1', selection: { groups, switches } });
      const response = await h.service.execute('search_tools', { query }, request);
      return (JSON.parse(response.content) as { tools: Array<{ name: string; parameters?: unknown }> }).tools;
    };
    expect(await run('结清账单', { billing_settle: 'on' })).toEqual([
      expect.objectContaining({ name: 'billing_settle', parameters: expect.objectContaining({ type: 'object' }) }),
    ]);
    expect((await run('通用帮助', { helper: 'off' }, ['*'])).map(tool => tool.name)).not.toContain('helper');
    expect((await run('通用帮助', {}, ['*'])).map(tool => tool.name)).toContain('helper');
  });

  it('分组名是文字对象：目录与搜索按它的原文', async () => {
    const h = await world();
    h.service.registerGroup({ name: 'translate', label: t('label'), description: '把文字译成别的语言' });
    h.service.register({
      groups: ['translate'],
      definition: {
        type: 'function',
        function: { name: 'translate_text', description: '翻译', parameters: { type: 'object', properties: {} } },
      },
      handler: async () => '{}',
    });
    const catalog = (await h.visible(['translate', 'other']))[0].function.description;
    expect(catalog).toContain('- 翻译工具（translate）：');
    expect((await h.search('翻译工具', ['translate'])).tools.map(tool => tool.name)).toEqual(['translate_text']);
  });

  it('名称精确和前缀优先，同分结果保持注册顺序', async () => {
    const h = await world();
    expect((await h.search('canvas_task', ['canvas'])).tools.map(tool => tool.name)[0]).toBe('canvas_task');
    expect((await h.search('canvas', ['canvas'])).tools.map(tool => tool.name).slice(0, 2)).toEqual([
      'canvas_status',
      'canvas_task',
    ]);
  });

  it('各关键词的得分相加，工具自己的说明压过同组共用的分组说明', async () => {
    const h = await world();
    h.service.registerGroup({ name: 'onebot-admin', label: 'OneBot 群管', description: '禁言、踢人等群管理操作' });
    h.service.registerGroup({
      name: 'onebot-daily',
      label: 'OneBot 只读与日常',
      description: '查群信息、戳一戳、好友赞',
    });
    for (const [name, description, group] of [
      ['onebot_group_ban', '禁言群成员', 'onebot-admin'],
      ['onebot_group_kick', '把成员踢出群', 'onebot-admin'],
      ['onebot_get_group_info', '查群信息', 'onebot-daily'],
      ['onebot_get_member_info', '查群成员信息', 'onebot-daily'],
      ['onebot_poke', '戳一戳群成员或好友', 'onebot-daily'],
    ] as const) {
      h.service.register({
        groups: [group],
        definition: {
          type: 'function',
          function: { name, description, parameters: { type: 'object', properties: {} } },
        },
        handler: async () => '{}',
      });
    }
    const groups = ['onebot-admin', 'onebot-daily'];
    expect((await h.search('onebot 戳一戳', groups)).tools[0]?.name).toBe('onebot_poke');
    expect((await h.search('戳一戳', groups)).tools[0]?.name).toBe('onebot_poke');
  });

  it('found 是匹配总数；有下一页时 hint 先说还有几个、怎么翻，offset 超出匹配数时照实说', async () => {
    const h = await world(true, 23, 10);
    const first = await h.search('bulk_operation', ['bulk']);
    expect(first.found).toBe(23);
    expect(first).not.toHaveProperty('pagination');
    expect(first.hint).toContain('offset=10');
    expect(first.hint).not.toContain('无需再次搜索');
    const beyond = await h.search('bulk_operation', ['bulk'], { offset: 40 });
    expect(beyond.found).toBe(23);
    expect(beyond.tools).toEqual([]);
    expect(beyond.hint).not.toContain('未找到匹配的工具');
    expect(beyond.hint).toContain('offset 超出匹配数 23');
  });

  it('一页放不进单条结果的上限时少给几个，照 hint 写的位置接着取，一个不漏', async () => {
    const h = await world(true, 23, 0);
    const whole = await h.search('bulk_operation', ['bulk']);
    expect(whole.tools).toHaveLength(23);
    const tokens = estimateTextTokens(JSON.stringify(whole));
    // 几个正好放得下就给几个，不少给
    for (let limit = 1; limit <= 23; limit++) {
      const page = await h.search('bulk_operation', ['bulk'], { limit });
      const bound = estimateTextTokens(JSON.stringify(page));
      expect(await h.search('bulk_operation', ['bulk'], {}, bound)).toEqual(page);
    }
    for (const bound of [Math.ceil(tokens / 2), 1]) {
      const got: unknown[] = [];
      for (let more = true; more; ) {
        const page = await h.search('bulk_operation', ['bulk'], { offset: got.length }, bound);
        // 一个也放不下时照给一个，接着取总能往前走
        if (bound > 1) expect(estimateTextTokens(JSON.stringify(page))).toBeLessThanOrEqual(bound);
        else expect(page.tools).toHaveLength(1);
        got.push(...page.tools);
        more = got.length < page.found;
        if (more) expect(page.hint).toContain(`还有 ${23 - got.length} 个没给：用 offset=${got.length} 查看下一页`);
        else expect(page.hint).not.toContain('offset');
      }
      expect(got).toEqual(whole.tools);
    }
  });

  describe('第一个工具自己就超过单条结果的上限，结果从尾部截掉', () => {
    /** 两个说明很长的工具里只给得出第一个；seen 是截到上限之后模型看到的 */
    async function searchLong() {
      const h = await world();
      for (const name of ['zz_long', 'zz_next'])
        h.service.register({
          groups: ['canvas'],
          definition: {
            type: 'function',
            function: { name, description: '很长的说明'.repeat(400), parameters: { type: 'object', properties: {} } },
          },
          handler: async () => '{}',
        });
      const resultMaxTokens = 300;
      const { content } = await h.service.execute(
        'search_tools',
        { query: 'zz' },
        toolRequest({ sessionId: 'room-1', selection: { groups: ['canvas'], switches: {} }, resultMaxTokens }),
      );
      expect(estimateTextTokens(content)).toBeGreaterThan(resultMaxTokens);
      return { ...h, seen: content.slice(0, tokenPrefixLength(content, resultMaxTokens)) };
    }

    it('仍看得到给出的是哪一个、还有几个、从哪里接着取', async () => {
      const { seen } = await searchLong();
      expect(seen).toContain('"found":2');
      expect(seen).toContain('还有 1 个没给：用 offset=1 查看下一页');
      expect(seen).toContain('zz_long');
    });

    it('固定入口关着时，给出的照样激活：下一次请求带上它的定义，没给的不带', async () => {
      const { seen, visible } = await searchLong();
      const call = { id: 's', type: 'function' as const, function: { name: 'search_tools', arguments: '{}' } };
      const given = await visible(
        ['canvas'],
        [
          { role: 'assistant', content: null, toolCalls: [call] },
          { role: 'tool', content: seen, toolCallId: 's' },
        ],
      );
      expect(given.map(def => def.function.name)).toEqual(['search_tools', 'zz_long']);
    });
  });

  it('登记时声明 direct 的工具不折进搜索：在本轮工具里就带完整定义直接给，分组没开的照旧不给', async () => {
    const h = await world();
    for (const [name, groups] of [
      ['canvas_direct', ['canvas']],
      ['billing_direct', ['billing']],
    ] as const) {
      h.service.register({
        direct: true,
        groups: [...groups],
        definition: {
          type: 'function',
          function: { name, description: '直接给', parameters: { type: 'object', properties: {} } },
        },
        handler: async () => '{}',
      });
    }
    expect((await h.visible(['canvas'])).map(def => def.function.name)).toEqual(['search_tools', 'canvas_direct']);
  });

  it('search_tools 登记时声明 lookup：只为找工具、本身不做事', async () => {
    const h = await world();
    expect(h.service.getAll().find(tool => tool.name === 'search_tools')?.lookup).toBe(true);
    expect(h.service.getAll().find(tool => tool.name === 'helper')?.lookup).toBeUndefined();
  });

  it('showToolNames 关闭时不注入能力目录，搜索仍按分组可用', async () => {
    const h = await world(false);
    const catalog = (await h.visible(['canvas']))[0].function.description;
    expect(catalog).not.toContain('画布创作');
    expect(catalog).not.toContain('canvas_task');
    expect((await h.search('画布创作', ['canvas'])).tools.map(tool => tool.name)).toContain('canvas_task');
  });

  it('大量组说明受固定长度预算约束', async () => {
    const h = await world();
    const enabled = ['canvas'];
    for (let i = 0; i < 80; i++) {
      const group = `group_${i}`;
      enabled.push(group);
      h.service.registerGroup({ name: group, label: `能力${i}`, description: '说明'.repeat(100) });
      h.service.register({
        groups: [group],
        definition: {
          type: 'function',
          function: { name: `tool_${i}`, description: '测试', parameters: { type: 'object', properties: {} } },
        },
        handler: async () => '{}',
      });
    }
    const catalog = (await h.visible(enabled))[0].function.description;
    expect(catalog.length).toBeLessThan(4000);
    expect(catalog).toContain('更多');
  });

  it('前组有 200 个工具时，有限目录仍保留后组能力和工具示例', async () => {
    const h = await world(true, 200);
    const catalog = (await h.visible(['bulk', 'canvas']))[0].function.description;
    expect(catalog.length).toBeLessThan(4000);
    expect(catalog).toContain('庞大操作集');
    expect(catalog).toContain('画布创作');
    expect(catalog).toContain('制作网页、图像和动画');
    expect(catalog).toContain('canvas_task');
    expect(catalog).not.toContain('账单结算');
    expect(catalog).not.toContain('billing_settle');
  });

  it('模型请求过大仍受宿主单次上限约束，较小 limit 与分页不漏结果', async () => {
    const h = await world(true, 23, 10);
    const oversized = await h.search('bulk_operation', ['bulk'], { limit: 10000 });
    expect(oversized.tools).toHaveLength(10);
    expect(oversized.found).toBe(23);
    expect(oversized.hint).toContain('还有 13 个没给：用 offset=10 查看下一页');
    const names: string[] = [];
    for (let offset = 0; offset < 23; offset += 4) {
      const page = await h.search('bulk_operation', ['bulk'], { limit: 4, offset });
      expect(page.tools.length).toBeLessThanOrEqual(4);
      names.push(...page.tools.map(tool => tool.name));
    }
    expect(names).toEqual(Array.from({ length: 23 }, (_, i) => `bulk_operation_${String(i).padStart(3, '0')}`));
  });

  it('非有限及非正 limit 用宿主默认值，正小数至少返回一项；宿主上限 0 可主动放宽', async () => {
    const bounded = await world(true, 23, 10);
    for (const limit of [Number.POSITIVE_INFINITY, Number.NaN, 0, -3]) {
      expect((await bounded.search('bulk_operation', ['bulk'], { limit })).tools).toHaveLength(10);
    }
    expect((await bounded.search('bulk_operation', ['bulk'], { limit: 0.5 })).tools).toHaveLength(1);
    const unlimited = await world(true, 23, 0);
    expect((await unlimited.search('bulk_operation', ['bulk'], { limit: 20 })).tools).toHaveLength(20);
    expect((await unlimited.search('bulk_operation', ['bulk'])).tools).toHaveLength(23);
  });

  it('宿主上限配置拒绝负数与小数，回落默认 5', async () => {
    for (const configured of [-1, 2.5]) {
      const h = await world(true, 23, configured);
      expect((await h.search('bulk_operation', ['bulk'], { limit: 10000 })).tools).toHaveLength(5);
    }
  });
});

describe('限场所的工具', () => {
  it('在场所是它的会话里搜得到，声明 direct 的直接给；别的会话里都没有', async () => {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    // 会话的场所：room-1 在项目一里，其余在默认工作区
    app.bind({ provide }).provide.use(sessionManager, {
      getSession: () => undefined,
      placeOf: (id: string) => ({ key: id === 'room-1' ? 'workspace:p1' : 'workspace:default' }),
    } as never);
    await app.plugins.register(sessionValuesPlugin({}));
    await app.plugins.register(toolsPlugin);
    await app.plugins.register(toolSearch, { maxDirectTools: 1 });
    const host = app.bind({ hooks, tools });
    const service = host.tools.use;
    for (const [name, direct] of [
      ['project_lookup', false],
      ['project_direct', true],
    ] as const) {
      service.register({
        place: 'workspace:p1',
        ...(direct && { direct }),
        definition: {
          type: 'function',
          function: { name, description: '项目里的查询', parameters: { type: 'object', properties: {} } },
        },
        handler: async () => '{}',
      });
    }
    service.register({
      definition: {
        type: 'function',
        function: { name: 'elsewhere', description: '处处可见', parameters: { type: 'object', properties: {} } },
      },
      handler: async () => '{}',
    });
    const search = async (sessionId: string) => {
      const response = await service.execute(
        'search_tools',
        { query: '项目里的查询' },
        toolRequest({ sessionId, selection: { groups: ['*'], switches: {} } }),
      );
      return (JSON.parse(response.content) as { tools: Array<{ name: string }> }).tools.map(tool => tool.name);
    };
    const shown = async (sessionId: string) => {
      const data: HookContextMap['agent:llm:before'] = {
        messages: [],
        tools: service.getDefinitions({ selection: { groups: ['*'], switches: {} }, sessionId }),
        acceptsImages: false,
        sessionId,
      };
      await host.hooks.use.run('agent:llm:before', data, async () => {});
      return data.tools.map(def => def.function.name);
    };
    expect((await search('room-1')).sort()).toEqual(['project_direct', 'project_lookup']);
    expect(await search('room-2')).toEqual([]);
    expect(await shown('room-1')).toContain('project_direct');
    expect(await shown('room-2')).not.toContain('project_direct');
  });
});
