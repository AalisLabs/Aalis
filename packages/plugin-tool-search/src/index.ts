import type {} from '@aalis/api-agent'; // 本包唯一的 declaration merging 激活点（agent:* 钩子与 agent:prompt 贡献点）——删掉会丢键类型，不可删
import type {} from '@aalis/api-checkpoint'; // 加载 checkpoint:state 贡献点的键
import { contributions } from '@aalis/api-contributions';
import { hooks } from '@aalis/api-hooks';
import { estimateTextTokens } from '@aalis/api-llm';
import type {} from '@aalis/api-memory'; // declaration merging：memory:clear 钩子类型
import type { ToolCallContext, ToolDefinition, ToolGroupInfo, ToolSummary } from '@aalis/api-tools';
import { tools } from '@aalis/api-tools';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { type BoundOf, config, definePlugin, logger, optional } from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import { toSource } from '@aalis/schema-i18n';
import { t } from './texts.js';

const configSchema = defineConfig({
  enabled: {
    type: 'boolean',
    label: t('enabledLabel'),
    default: true,
    description: t('enabledDescription'),
  },
  showToolNames: {
    type: 'boolean',
    label: t('showToolNamesLabel'),
    default: true,
    description: t('showToolNamesDescription'),
  },
  maxDirectTools: {
    type: 'number',
    label: t('maxDirectToolsLabel'),
    default: 5,
    description: t('maxDirectToolsDescription'),
  },
  maxSearchResults: {
    type: 'number',
    label: t('maxSearchResultsLabel'),
    default: 5,
    min: 0,
    integer: true,
    description: t('maxSearchResultsDescription'),
  },
  alwaysDirectTools: {
    type: 'multiselect',
    label: t('alwaysDirectToolsLabel'),
    default: [],
    allowCustom: true,
    description: t('alwaysDirectToolsDescription'),
  },
  maxDiscoveredKeep: {
    type: 'number',
    label: t('maxDiscoveredKeepLabel'),
    default: 20,
    description: t('maxDiscoveredKeepDescription'),
  },
  stableDispatch: {
    type: 'boolean',
    label: t('stableDispatchLabel'),
    default: true,
    description: t('stableDispatchDescription'),
  },
});

// ===== 常量 =====

/** search_tools 自身的工具名 */
const SEARCH_TOOL_NAME = 'search_tools';
const DISPATCH_TOOL_NAME = 'dispatch_tool';
const CATALOG_MAX_CHARS = 3200;
const SUMMARY_MAX_CHARS = 90;
const GROUP_TOOL_EXAMPLES = 3;

// ===== 工具搜索逻辑 =====

/**
 * 构建 search_tools 的工具定义
 * 当 showToolNames 开启时，description 中会附带本轮可用能力目录。
 */
function buildSearchToolDef(catalog?: string, stableDispatch = false): ToolDefinition {
  let description =
    (stableDispatch
      ? '发现系统中的功能工具。搜索结果包含完整参数定义；通过 dispatch_tool 的 name、args 调用搜索到的工具。'
      : '发现并激活系统中的功能工具。搜索到的工具会被系统自动激活，你可以直接调用它们（搜索结果直接包含完整参数定义）。') +
    '\n本工具仅用于发现可调用的功能工具，不会返回任何实际内容。' +
    '\n能直接回答的简单问题无需调用工具；需要工具时，先搜索再直接调用即可。';

  if (catalog) {
    description +=
      '\n\n下方能力目录仅用于了解本轮可用功能、寻找搜索词。' +
      '\n**严禁**仅凭目录直接调用工具——它们的参数 schema 你并不知道，' +
      '凭名字直接调用会产生参数幻觉、危险副作用或意外失败。' +
      '\n要使用目录中的任何工具，必须先调用 search_tools 拿到完整 parameters 定义后再调用。' +
      `\n\n当前可用能力目录（仅供搜索参考，禁止直接调用）：\n${catalog}`;
  }

  return {
    type: 'function',
    function: {
      name: SEARCH_TOOL_NAME,
      description,
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '工具名称或搜索关键词（空字符串返回所有工具摘要）',
          },
          limit: {
            type: 'number',
            description: '本次返回的最大工具数量（默认由系统配置决定）',
          },
          offset: {
            type: 'number',
            description: '跳过前 N 条结果，用于翻页（默认 0）',
          },
        },
        required: ['query'],
      },
    },
  };
}

/**
 * 在工具摘要列表中按关键词搜索。每个关键词取命中的最具体一档：名字全等 6、前缀 5、包含 4、工具自己的说明 2、所在分组的
 * 名字与说明 1（分组说明是同组工具共用的，不如工具自己的说明具体）；整条的得分是各关键词得分之和，多命中一个关键词的排前面，
 * 同分保留工具表里的次序
 */
function searchTools(summaries: ToolSummary[], query: string, groups: readonly ToolGroupInfo[]): ToolSummary[] {
  // 排除 search_tools 自身
  const pool = summaries.filter(s => s.name !== SEARCH_TOOL_NAME && s.name !== DISPATCH_TOOL_NAME);

  if (!query.trim()) return pool;

  const keywords = query.toLowerCase().split(/\s+/).filter(Boolean);
  const groupByName = new Map(groups.map(group => [group.name, group]));
  return pool
    .map((tool, index) => {
      const name = tool.name.toLowerCase();
      const description = tool.description.toLowerCase();
      const groupText = tool.groups
        .map(key => groupByName.get(key))
        .filter((group): group is ToolGroupInfo => !!group)
        .map(group => `${group.name} ${toSource(group.label)} ${group.description ?? ''}`.toLowerCase())
        .join(' ');
      let score = 0;
      for (const keyword of keywords) {
        if (name === keyword) score += 6;
        else if (name.startsWith(keyword)) score += 5;
        else if (name.includes(keyword)) score += 4;
        else if (description.includes(keyword)) score += 2;
        else if (groupText.includes(keyword)) score += 1;
      }
      return { tool, index, score };
    })
    .filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(entry => entry.tool);
}

function short(value: string): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  return [...clean].slice(0, SUMMARY_MAX_CHARS).join('') + ([...clean].length > SUMMARY_MAX_CHARS ? '…' : '');
}

/** 只使用本轮原始工具定义里的名字；多分组工具不能单独证明某个分组已启用。 */
function capabilityCatalog(
  defs: readonly ToolDefinition[],
  summaries: readonly ToolSummary[],
  groups: readonly ToolGroupInfo[],
): string {
  const byName = new Map(summaries.map(summary => [summary.name, summary]));
  const visible = defs
    .filter(def => def.function.name !== SEARCH_TOOL_NAME && def.function.name !== DISPATCH_TOOL_NAME)
    .map(
      (def): ToolSummary =>
        byName.get(def.function.name) ?? { name: def.function.name, description: def.function.description, groups: [] },
    );
  const provenGroups = new Set(
    visible.filter(summary => summary.groups.length === 1).map(summary => summary.groups[0]),
  );
  const assigned = new Set<string>();
  const lines: string[] = [];
  for (const group of groups) {
    if (!provenGroups.has(group.name)) continue;
    const members = visible.filter(summary => summary.groups.includes(group.name));
    if (members.length === 0) continue;
    for (const member of members) assigned.add(member.name);
    const examples = members
      .slice(0, GROUP_TOOL_EXAMPLES)
      .map(item => item.name)
      .join('、');
    const more = members.length > GROUP_TOOL_EXAMPLES ? `等 ${members.length} 个` : '';
    lines.push(
      `- ${toSource(group.label)}（${group.name}）：${short(group.description ?? '')}；工具 ${examples}${more}`,
    );
  }
  for (const summary of visible) {
    if (assigned.has(summary.name)) continue;
    lines.push(`- ${summary.name}：${short(summary.description)}`);
  }
  let result = '';
  for (let i = 0; i < lines.length; i++) {
    const next = result ? `${result}\n${lines[i]}` : lines[i];
    if (next.length > CATALOG_MAX_CHARS) {
      const suffix = '\n- 更多可用工具：用 search_tools 空 query 分页查看。';
      return `${result.slice(0, CATALOG_MAX_CHARS - suffix.length)}${suffix}`;
    }
    result = next;
  }
  return result;
}

/**
 * 从消息历史中提取「已发现」工具名集合
 *
 * 两类来源都算已发现（语义：模型已经知道这个工具叫什么并且能调到）：
 *   1. search_tools 调用结果里返回过的工具名
 *   2. assistant.toolCalls 中实际被调用且收到执行结果（即对应 tool 消息存在）的工具名
 *      —— 这覆盖「模型靠工具名清单 hallucinate 直接调出」的情况，避免下轮又只看到 search_tools。
 *
 * 返回值按「最近一次出现的时间正序排列」：调用方可对 size 做 FIFO 截断保留最近 N 个。
 */
/**
 * 会话级已发现工具注册表。
 *
 * 根修:发现证据原本只从消息历史反推,而上下文裁剪会把旧 assistant+tool 组
 * 压成纯文本(toolCalls/toolCallId 结构消失)——长任务中途,已激活的工具会从
 * 可见列表悄然蒸发,模型突然调不了刚用过的工具。注册表把每轮提取结果做并集
 * 持久(进程内存级),对查阅久远消息的完整性不再敏感;memory:clear 时同步重置。
 */
export class DiscoveredToolsRegistry {
  private sessions = new Map<string, Map<string, true>>();

  constructor(
    private maxPerSession: number,
    private maxSessions = 500,
  ) {}

  /** 把 names 排到最近的一端，返回该会话当前完整的发现集；超出上限的从最久没用的去掉 */
  absorb(sessionId: string, names: Iterable<string>): Set<string> {
    let reg = this.sessions.get(sessionId);
    if (!reg) {
      reg = new Map();
    } else {
      this.sessions.delete(sessionId); // 活跃会话顶到尾部
    }
    this.sessions.set(sessionId, reg);
    while (this.sessions.size > this.maxSessions) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
    for (const name of names) {
      if (reg.has(name)) reg.delete(name);
      reg.set(name, true);
    }
    while (this.maxPerSession > 0 && reg.size > this.maxPerSession) {
      const oldest = reg.keys().next().value;
      if (oldest === undefined) break;
      reg.delete(oldest);
    }
    return new Set(reg.keys());
  }

  /** 只读探视(不刷新 LRU、不创建会话) */
  peek(sessionId: string): Set<string> {
    return new Set(this.sessions.get(sessionId)?.keys() ?? []);
  }

  clear(sessionId?: string): void {
    if (sessionId) this.sessions.delete(sessionId);
    else this.sessions.clear();
  }
}

export function extractDiscoveredTools(
  messages: {
    role: string;
    content?: string | null;
    toolCalls?: { id: string; function: { name: string } }[];
    toolCallId?: string;
  }[],
  maxKeep: number,
): Set<string> {
  // Map 保持插入顺序；重复出现时 delete+set 把它顶到末尾，天然 LRU
  const ordered = new Map<string, true>();

  // 第一遍：识别 search_tools 调用 id 与所有「收到了 tool 响应」的 toolCallId
  const searchCallIds = new Set<string>();
  const respondedToolCallIds = new Set<string>();
  for (const msg of messages) {
    if (msg.role === 'assistant' && msg.toolCalls) {
      for (const tc of msg.toolCalls) {
        if (tc.function.name === SEARCH_TOOL_NAME) searchCallIds.add(tc.id);
      }
    } else if (msg.role === 'tool' && msg.toolCallId) {
      respondedToolCallIds.add(msg.toolCallId);
    }
  }

  // 第二遍：按消息时序累积
  for (const msg of messages) {
    if (msg.role === 'assistant' && msg.toolCalls) {
      for (const tc of msg.toolCalls) {
        const name = tc.function.name;
        if (name === SEARCH_TOOL_NAME || name === DISPATCH_TOOL_NAME) continue;
        if (!respondedToolCallIds.has(tc.id)) continue;
        if (ordered.has(name)) ordered.delete(name);
        ordered.set(name, true);
      }
      continue;
    }
    if (msg.role === 'tool' && msg.toolCallId && searchCallIds.has(msg.toolCallId) && msg.content) {
      try {
        const result = JSON.parse(msg.content);
        if (Array.isArray(result.tools)) {
          for (const t of result.tools) {
            if (typeof t?.name !== 'string') continue;
            if (ordered.has(t.name)) ordered.delete(t.name);
            ordered.set(t.name, true);
          }
        }
      } catch {
        // 结果解析失败，忽略
      }
    }
  }

  if (maxKeep > 0 && ordered.size > maxKeep) {
    const arr = [...ordered.keys()];
    return new Set(arr.slice(-maxKeep));
  }
  return new Set(ordered.keys());
}

function normalizeToolNames(value: string[]): Set<string> {
  return new Set(value.map(item => item.trim()).filter(Boolean));
}

// ===== 插件入口 =====

// tools 只作可选依赖：本插件没有它也能装载（搜索层此时什么都注册不上），激活条件与依赖到齐无关
const uses = { tools: optional(tools), contributions: optional(contributions), hooks, logger, config };
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-tool-search',
  displayName: t('displayName'),
  subsystem: 'tools',
  configSchema,
  uses,
  apply: registerToolSearch,
});

function registerToolSearch({ tools, contributions, hooks, logger, config }: Caps): void {
  const cfg = parseConfig(configSchema, config.use, logger.use);
  const enabled = cfg.enabled;
  const showToolNames = cfg.showToolNames;
  const maxDirectTools = cfg.maxDirectTools;
  const maxSearchResults = cfg.maxSearchResults;
  const alwaysDirectTools = normalizeToolNames(cfg.alwaysDirectTools);
  const maxDiscoveredKeep = Math.max(0, Math.floor(cfg.maxDiscoveredKeep));
  const stableDispatch = cfg.stableDispatch;
  const discoveredRegistry = new DiscoveredToolsRegistry(maxDiscoveredKeep);
  // /clear 等记忆清除时同步遗忘发现集,与"会话重新开始"的语义对齐;发现集属会话上下文,只随 context 清
  hooks.use.middleware('memory:clear', async (data, next) => {
    if (!data.types || data.types.includes('context')) {
      if (data.scope === 'all') discoveredRegistry.clear();
      else if (data.sessionId) discoveredRegistry.clear(data.sessionId);
    }
    await next();
  });
  // 同属会话上下文：作为会话状态交给检查点，回滚对话时跟着回去
  contributions.use.contribute('checkpoint:state', {
    id: 'discovered',
    read: sessionId => [...discoveredRegistry.peek(sessionId)],
    write(sessionId, value) {
      discoveredRegistry.clear(sessionId);
      discoveredRegistry.absorb(sessionId, (value ?? []) as string[]);
    },
  });
  const warnedMissingDirectTools = new Set<string>();

  if (!enabled) {
    logger.use.info('工具搜索层已停用');
    return;
  }

  if (stableDispatch) {
    tools.use.register({
      definition: {
        type: 'function',
        function: {
          name: DISPATCH_TOOL_NAME,
          description: '调用 search_tools 已发现的工具。name 填搜索结果中的准确工具名，args 填其参数。',
          parameters: {
            type: 'object',
            properties: {
              name: { type: 'string', description: '已发现工具的准确名称' },
              args: { type: 'object', description: '按搜索结果中的 parameters 填写' },
            },
            required: ['name', 'args'],
          },
        },
      },
      policy: { level: 0, confirm: false },
      lookup: true,
      handler: async () => JSON.stringify({ error: 'dispatch_tool 只能由 agent 在调用前转换为真实工具' }),
    });
    hooks.use.middleware('agent:tool:before', async (data, next) => {
      if (data.name === DISPATCH_TOOL_NAME) {
        const name = data.args.name;
        const args = data.args.args;
        if (typeof name !== 'string' || !discoveredRegistry.peek(data.toolCallContext.sessionId).has(name)) {
          throw new Error('工具尚未在此会话发现');
        }
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('工具参数必须是对象');
        data.name = name;
        data.args = args as Record<string, unknown>;
      }
      await next();
    });
  }

  // 注册 search_tools 工具（初始定义，钩子中会动态更新 description）
  tools.use.register({
    definition: buildSearchToolDef(undefined, stableDispatch),
    policy: { level: 0, confirm: false },
    lookup: true,
    async handler(args: Record<string, unknown>, callCtx: ToolCallContext) {
      const query = String(args.query ?? '');
      const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
      // 模型可以收窄单次结果，但不能越过宿主配置的正上限；也不多过记得住的个数，否则排在前面的给出时就被后面的挤掉。
      const defaultLimit = maxSearchResults > 0 ? maxSearchResults : Infinity;
      const requestedLimit = (args.limit as number) > 0 ? Math.max(1, Math.floor(args.limit as number)) : defaultLimit;
      const effectiveLimit = Math.min(
        defaultLimit,
        requestedLimit,
        maxDiscoveredKeep > 0 ? maxDiscoveredKeep : Infinity,
      );

      // handler 由 tools 提供者自己调用，正常情况下它必然在场；缺席只可能是拆卸竞态
      if (!tools.present) return JSON.stringify({ error: '工具服务当前不可用，请稍后重试' });
      const service = tools.use;

      // 按这个会话选的工具过滤，只列这个会话看得见的（限场所的工具在它的场所里才有）
      const filter = { ...(callCtx.selection && { selection: callCtx.selection }), sessionId: callCtx.sessionId };
      const summaries = service.getSummaries(filter);
      const enabled = callCtx.selection?.groups ?? [];
      const groups = service.getGroups().filter(group => enabled.includes('*') || enabled.includes(group.name));
      const allResults = searchTools(summaries, query, groups);
      // 搜索结果直接包含完整参数定义（parameters schema），配合 getDefinitions 提供

      // 获取完整工具定义（含 parameters schema），构建查找表
      const defs = service.getDefinitions(filter);
      const defMap = new Map(defs.map(d => [d.function.name, d]));

      const alreadyDiscovered = stableDispatch ? discoveredRegistry.peek(callCtx.sessionId) : new Set<string>();
      const most = allResults.slice(offset, offset + effectiveLimit).length;
      const page = (count: number) => {
        const next = offset + count;
        const paged = allResults.slice(offset, next);
        const toolDetails = paged.map(t => {
          const def = defMap.get(t.name);
          // 精确点名可按需重取 schema：历史裁剪后模型可能记得名称却忘了参数。
          const fresh = !alreadyDiscovered.has(t.name) || query.trim().toLowerCase() === t.name.toLowerCase();
          return {
            name: t.name,
            description: t.description,
            ...(!stableDispatch || fresh ? { parameters: def?.function.parameters } : {}),
          };
        });

        // 收集搜索结果所在分组中未包含的其他工具，作为关联提示
        const resultNames = new Set(paged.map(r => r.name));
        const relatedNames = new Set<string>();
        for (const r of paged) {
          for (const s of summaries) {
            if (resultNames.has(s.name) || s.name === SEARCH_TOOL_NAME) continue;
            if (s.groups.some(g => r.groups.includes(g))) relatedNames.add(s.name);
          }
        }

        return JSON.stringify({
          found: allResults.length,
          hint:
            count > 0
              ? (next < allResults.length
                  ? `还有 ${allResults.length - next} 个没给：用 offset=${next} 查看下一页。`
                  : '') +
                (stableDispatch
                  ? '给出的工具可通过 dispatch_tool 调用，name 填准确工具名，args 按参数定义填写。这不代表同组或相关工具已发现。'
                  : '给出的工具已激活，参数定义在结果里，调用它们不必再为拿参数搜索。这并不代表同组工具都已激活，也不代表相关或类似的工具都已激活，对于其他工具你仍然需要使用 search_tools 激活。')
              : allResults.length > 0
                ? `offset 超出匹配数 ${allResults.length}。`
                : '未找到匹配的工具，请尝试其他关键词。',
          tools: toolDetails,
          ...(relatedNames.size > 0
            ? {
                related: `同组相关工具：${[...relatedNames].join(', ')}。如需使用，请先用 search_tools 激活。`,
              }
            : {}),
        });
      };

      // 整个结果不超过调用方给模型的上限（resultMaxTokens）：超过的会从尾部截掉，模型看不到排在后面的工具，也看不到怎样接着取。
      // 先看整页放不放得下；放不下时少给几个，一个也放不下时给一个，接着取总能往前走。这一个自己就超过上限时照样会截掉尾部，
      // 所以 hint 排在工具前面
      let fits = Math.min(1, most);
      for (let upper = most, count = most; fits < upper; count = Math.ceil((fits + upper) / 2)) {
        if (estimateTextTokens(page(count)) <= (callCtx.resultMaxTokens ?? Infinity)) fits = count;
        else upper = count - 1;
      }

      discoveredRegistry.absorb(
        callCtx.sessionId,
        allResults.slice(offset, offset + fits).map(tool => tool.name),
      );
      logger.use.debug(`搜索工具「${query}」 → 匹配 ${allResults.length} 条，给出 ${fits} 条 (offset=${offset})`);

      return page(fits);
    },
  });

  // 调用过的算最近用过；经固定入口调的，这里给的已是真名
  hooks.use.middleware('agent:tool:after', async (data, next) => {
    if (data.name !== SEARCH_TOOL_NAME && data.name !== DISPATCH_TOOL_NAME)
      discoveredRegistry.absorb(data.toolCallContext.sessionId, [data.name]);
    await next();
  });

  // 注册 agent:llm:before 钩子 —— 整体替换 data.tools(agent 每轮迭代会重置
  // tools 为原始全量后重跑本钩子,过滤幂等重算,与其它 handler 顺序无关)
  hooks.use.middleware('agent:llm:before', async (data, next) => {
    const allDefs = data.tools;

    // 工具很少时直接提供全部定义，搜索与调度入口不占阈值。
    const smallTools = allDefs.filter(def => def.function.name !== DISPATCH_TOOL_NAME);
    const functionalCount = smallTools.filter(def => def.function.name !== SEARCH_TOOL_NAME).length;
    if (functionalCount <= maxDirectTools) {
      if (stableDispatch) data.tools = smallTools;
      await next();
      return;
    }

    // 从消息历史提取已发现的工具，并入会话级注册表（裁剪摧毁消息证据后仍记得）。先后以给出、调用那一刻记下的为准，历史里认出的只补
    // 还没有的（重启之后集是空的），排在旧的一端：给出时被截断的结果在历史里认不出，照历史重排会把刚给出的排成最旧的、当即挤掉
    const sessionId = data.sessionId ?? 'default';
    const discovered = discoveredRegistry.absorb(sessionId, [
      ...extractDiscoveredTools(data.messages, maxDiscoveredKeep),
      ...discoveredRegistry.peek(sessionId),
    ]);

    // 本轮工具已由 agent 按会话选的工具过滤；摘要只取说明、分组与 direct，给模型的以 allDefs 为准。
    const otherToolNames = allDefs
      .map(d => d.function.name)
      .filter(n => n !== SEARCH_TOOL_NAME && n !== DISPATCH_TOOL_NAME);
    const service = tools.present ? tools.use : undefined;
    const summaries =
      service?.getSummaries({ selection: { groups: ['*'], switches: {} }, sessionId: data.sessionId }) ?? [];
    const catalog = showToolNames ? capabilityCatalog(allDefs, summaries, service?.getGroups() ?? []) : undefined;
    const searchDef = buildSearchToolDef(catalog, stableDispatch);
    // 直出的：配置里的名单，加上登记时声明了 direct 的
    const direct = new Set([...alwaysDirectTools, ...summaries.filter(s => s.direct).map(s => s.name)]);

    // 构建筛选后的工具列表：search_tools + 直出工具 + 已发现工具完整定义
    const filtered: ToolDefinition[] = [searchDef];
    if (stableDispatch) {
      const dispatch = allDefs.find(def => def.function.name === DISPATCH_TOOL_NAME);
      if (dispatch) filtered.push(dispatch);
    }
    const visibleToolNames = new Set<string>();
    let directVisibleCount = 0;
    let discoveredVisibleCount = 0;
    for (const def of allDefs) {
      const toolName = def.function.name;
      if (toolName === SEARCH_TOOL_NAME || toolName === DISPATCH_TOOL_NAME) continue;
      const isDirect = direct.has(toolName);
      const isDiscovered = discovered.has(toolName);
      if (!isDirect && (stableDispatch || !isDiscovered)) continue;
      if (visibleToolNames.has(toolName)) continue;
      visibleToolNames.add(toolName);
      if (isDirect) directVisibleCount += 1;
      else if (isDiscovered) discoveredVisibleCount += 1;
      filtered.push(def);
    }

    if (alwaysDirectTools.size > 0) {
      for (const toolName of alwaysDirectTools) {
        if (!otherToolNames.includes(toolName) && !warnedMissingDirectTools.has(toolName)) {
          warnedMissingDirectTools.add(toolName);
          logger.use.warn(`直出工具未注册或当前不可用: ${toolName}`);
        }
      }
    }

    data.tools = filtered;
    logger.use.debug(
      `工具搜索层: ${allDefs.length} 个工具 → 暴露 ${filtered.length} 个` +
        ` (直出 ${directVisibleCount}/${direct.size}, 已发现 ${discoveredVisibleCount}/${discovered.size}, 能力目录: ${showToolNames ? '是' : '否'})`,
    );

    await next();
  });
}
