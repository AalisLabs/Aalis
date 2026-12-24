/**
 * @aalis/plugin-mcp-client
 *
 * 作为 MCP client 连接外部 MCP servers（通过 stdio），把它们的 tools
 * 包装注册到 Aalis 的 ToolService，让 Aalis agent 可以直接调用。
 *
 * 设计要点：
 * - 每个 server 在 config.servers 里独立一项（id / command / args / env）
 * - 工具名加前缀 `mcp_<server-id>_<tool-name>` 避免与本地工具冲突
 * - 每个 server 注册一个工具分组 `mcp:<server-id>`
 * - 激活关闭时断开所有 client 连接（lifecycle.onDispose）
 * - 工具的门槛按 server 的 visibility 配置（默认只有 owner），一律要确认
 * - 连不上的 server 发一条 error 提示（WebUI 的「需要处理」与插件详情），提示归属这次激活：改好配置重载后撤回
 */

import { DEFAULT_APP_NAMES, type HostPaths, hostPaths } from '@aalis/api-host-paths';
import { type Network, network as networkService } from '@aalis/api-network';
import { type ReachService, reach } from '@aalis/api-reach';
import type { BoundTools, RegisteredTool, ToolDefinition, ToolExecutionResult } from '@aalis/api-tools';
import { takenBackgroundParams, tools as toolsService, wrapUntrustedContent } from '@aalis/api-tools';
import { type BoundWebui, webuiServer } from '@aalis/api-webui';
import {
  config as configService,
  definePlugin,
  type HostConfig,
  hostConfig as hostConfigService,
  type LifecycleCap,
  type Logger,
  lifecycle as lifecycleService,
  logger as loggerService,
  optional,
  type ServiceSelection,
} from '@aalis/core';
import { type ConfigOf, defineConfig, parseConfig } from '@aalis/schema-config';
import { fingerprint, textOf } from '@aalis/schema-i18n';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { t } from './texts.js';

const PLUGIN_NAME = '@aalis/plugin-mcp-client';
/** setTimeout 能表示的最长延时（毫秒），工具调用的请求超时取它 */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** 桥接函数用到的能力：测试只需给这两样，不必伪造整个运行时 */
interface BridgeCaps {
  tools: BoundTools;
  logger: Logger;
}

interface Caps {
  tools: ServiceSelection<BoundTools>;
  logger: ServiceSelection<Logger>;
  lifecycle: ServiceSelection<LifecycleCap>;
  config: ServiceSelection<Readonly<Record<string, unknown>>>;
  hostConfig: ServiceSelection<HostConfig>;
  webui: ServiceSelection<BoundWebui>;
  /** MCP 服务器子进程的代理变量按本实例的出口给 */
  network: ServiceSelection<Network>;
  /** 握手时自报的名字按应用名派生，缺席时按缺省；开关服务器按主配置文件的路径交判定，缺席时开关不可用 */
  paths: ServiceSelection<HostPaths>;
  /** 开关服务器改的是主配置文件，改之前交判定；缺席时开关不可用 */
  reach: ServiceSelection<ReachService>;
}

const configSchema = defineConfig({
  servers: {
    type: 'array',
    label: t('serversLabel'),
    description: t('serversDescription'),
    items: {
      id: {
        type: 'string',
        label: t('idLabel'),
        description: t('idDescription'),
        required: true,
      },
      command: {
        type: 'string',
        label: t('commandLabel'),
        description: t('commandDescription'),
        required: true,
        format: 'executable',
        onInvalid: 'error',
      },
      args: {
        type: 'list',
        label: t('argsLabel'),
        description: t('argsDescription'),
        default: [],
        onInvalid: 'error',
      },
      env: {
        type: 'map',
        label: t('envLabel'),
        description: t('envDescription'),
        default: {},
        onInvalid: 'error',
        secret: true,
      },
      enabled: {
        type: 'boolean',
        label: t('enabledLabel'),
        description: t('enabledDescription'),
        default: true,
        onInvalid: 'error',
      },
      visibility: {
        type: 'select',
        label: t('visibilityLabel'),
        description: t('visibilityDescription'),
        default: 'owner',
        onInvalid: 'error',
        options: [
          { label: t('visibilityOwner'), value: 'owner' },
          { label: t('visibilityPublic'), value: 'public' },
          { label: t('visibilitySensitive'), value: 'sensitive' },
          { label: t('visibilityRestricted'), value: 'restricted' },
        ],
      },
    },
    default: [],
  },
});

/** 一条 server 配置（parseConfig 解析后的形状） */
type ServerSpec = ConfigOf<typeof configSchema>['servers'][number];

/**
 * server 配的档位定下它全部工具的门槛，缺省只有 owner；工具自报的注解不看。远端做什么插件看不见，一律要确认，owner 可在权限页
 * 逐个改门槛、关掉确认
 */
const TIER_LEVEL = { owner: 'owner', public: 0, sensitive: 1, restricted: 2 } as const satisfies Record<
  ServerSpec['visibility'],
  NonNullable<RegisteredTool['policy']>['level']
>;

interface ToolMeta {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
}

async function run(caps: Caps): Promise<void> {
  const cfg = parseConfig(configSchema, caps.config.use, caps.logger.use);
  const servers = cfg.servers
    .map(s => normalizeServerSpec(s, caps.logger.use))
    .filter((s): s is ServerSpec => s !== undefined);

  if (servers.length === 0) {
    caps.logger.use.info('未配置任何 MCP server，仅注册元数据工具');
    registerSelfServiceTools(caps, servers);
    return;
  }

  // 注册分组：每个 enabled server 一个分组，让平台可按需启用
  for (const spec of servers) {
    if (spec.enabled === false) continue;
    caps.tools.use.registerGroup({
      name: `mcp:${spec.id}`,
      label: `MCP / ${spec.id}`,
      summary: t('serverGroupSummary', { id: spec.id }),
      description: `通过 plugin-mcp-client 桥接的远端 MCP server「${spec.id}」`,
    });
  }

  // 并发连接所有 enabled servers；失败的不影响其他。停用或停机时中止，中止不记失败
  await Promise.all(
    servers
      .filter(s => s.enabled !== false)
      .map(spec =>
        connectServer(caps, spec).catch(err => {
          if (caps.lifecycle.use.signal.aborted) return;
          const reason = err instanceof Error ? err.message : String(err);
          caps.logger.use.error(`连接 MCP server「${spec.id}」失败: ${reason}`);
          caps.webui.use.notify({
            id: `connect:${spec.id}`,
            level: 'error',
            title: t('connectFailedTitle', { id: spec.id }),
            detail: t('connectFailedDetail', { reason: textOf(err) }),
            open: 'config',
          });
        }),
      ),
  );
  caps.lifecycle.use.signal.throwIfAborted();

  // 注册 agent 自服务工具：只读列表 + toggle 已配置 server 的启用开关。
  // 故意不提供「新增 server」工具——那等价于让 agent 任意 spawn 子进程，授权风险过大。
  // 若要新增 server，应在 WebUI / yaml 手工配置。
  registerSelfServiceTools(caps, servers);
}

/**
 * 在 ToolService 中注册 mcp_list_servers / mcp_set_server_enabled 两个 agent 自服务工具。
 * 二者都属于 `mcp:_meta` 分组，便于平台按需开放。
 */
function registerSelfServiceTools(caps: Caps, configured: readonly ServerSpec[]): void {
  const { tools } = caps;
  tools.use.registerGroup({
    name: 'mcp:_meta',
    label: t('metaGroup'),
    summary: t('metaGroupSummary'),
    description: '让 agent 列出和切换已配置的 MCP server（不能新增/删除条目）。',
  });

  tools.use.register({
    definition: {
      type: 'function',
      function: {
        name: 'mcp_list_servers',
        description: '列出本插件已配置的所有 MCP server（id / command / 当前 enabled 状态）。只读，不接触子进程。',
        parameters: { type: 'object', properties: {} },
      },
    },
    groups: ['mcp:_meta'],
    policy: { level: 0, confirm: false },
    parallel: true,
    handler: async () => {
      const list = configured.map((s, i) => ({
        index: i,
        id: s.id,
        command: s.command,
        enabled: s.enabled,
        // 档位是核心安全旋钮，列表须可见（只读回显，不含 env/args 等敏感项）
        visibility: s.visibility,
      }));
      return JSON.stringify(list, null, 2);
    },
  });

  tools.use.register({
    definition: {
      type: 'function',
      function: {
        name: 'mcp_set_server_enabled',
        description:
          '切换某个已配置 MCP server 的 enabled 字段并持久化；插件会自动重载让变更生效。' +
          '只能开关已存在的条目，不能新增；id 必须匹配 mcp_list_servers 返回的某项。',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '目标 server 的 id' },
            enabled: { type: 'boolean', description: 'true = 启用，false = 停用' },
          },
          required: ['id', 'enabled'],
        },
      },
    },
    groups: ['mcp:_meta'],
    // 写配置并触发重载，改的是本应用自己：只有 owner，改之前按写主配置文件交判定
    policy: { level: 'owner', confirm: false },
    touches: ['local:write'],
    handler: async (args, callCtx) => {
      const { id, enabled } = args as { id: string; enabled: boolean };
      const missing = { error: `没有 id="${id}" 的 server，请先用 mcp_list_servers 查看` };
      if (!configured.some(s => s.id === id)) return JSON.stringify(missing);

      // 没有配置文档就不动运行态：改了却存不下，重启后会悄悄回退
      if (!caps.hostConfig.present) return JSON.stringify({ error: '没有配置文档服务' });
      const doc = caps.hostConfig.use;

      // 以配置文档为底改写：解析后的配置补了默认值、丢了坏值，以它为底会把这些永久写进配置文件；
      // 文档里的 env 是密钥引用，原样交回即保持原值。没有这一条、没有变化时交回的是回执（字符串）
      const rewrite = (): Record<string, unknown> | string => {
        const current = doc.getPluginConfig(PLUGIN_NAME);
        const servers = Array.isArray(current.servers) ? [...current.servers] : [];
        const idx = servers.findIndex(s => {
          const raw = (s as Record<string, unknown> | null)?.id;
          // 与解析同一口径：不加引号的数字 id 按字符串认，mcp_list_servers 列出的也是字符串
          return (
            (typeof raw === 'string' || (typeof raw === 'number' && Number.isFinite(raw))) && String(raw).trim() === id
          );
        });
        if (idx < 0) return JSON.stringify(missing);

        const before = (servers[idx] as Record<string, unknown>) ?? {};
        if ((before.enabled !== false) === enabled) {
          return JSON.stringify({ ok: true, message: `无变化：server「${id}」当前 enabled=${enabled}` });
        }
        servers[idx] = { ...before, enabled };
        return { ...current, servers };
      };
      // 没有这一条、没有变化的不交判定
      const unchanged = rewrite();
      if (typeof unchanged === 'string') return unchanged;
      const credential = await caps.reach.use.forCall(callCtx);
      const verdict = await credential.require([{ effect: 'write', path: caps.paths.use.config }], callCtx.approveFor);
      if (!verdict.allowed) return JSON.stringify({ error: verdict.message });

      // 等判定时别的调用可能改过配置文档：重读一遍再改，从读到写文档之间不等待，不会盖掉别人的改动
      const next = rewrite();
      if (typeof next === 'string') return next;
      // 运行态、文档与落盘由宿主一步完成：重载本插件受理了就写文档、落盘并返回，不等重载做完（重载要关掉这一次激活，
      // 关闭又等这次调用落定）
      const result = await doc.applyPluginConfig(PLUGIN_NAME, next);
      if (result.status === 'refused') return JSON.stringify({ error: '插件当前不接受配置更新（停机中或正在卸载）' });
      // 配置文档与运行态原本不一致时，改成的值可能正是运行态的值，宿主不重载
      const effect = result.reloaded ? '插件正在重载、重载后生效' : '运行态已是这个值，不用重载';
      // 落盘失败时运行态已经切换：如实说明，别报成什么都没发生（save 自己记过日志）
      if (result.saveError !== undefined) {
        const err = result.saveError;
        return JSON.stringify({
          ok: true,
          message:
            `已将 server「${id}」设置为 enabled=${enabled}（${effect}）；` +
            `写入配置文件失败：${err instanceof Error ? err.message : String(err)}。配置文件里仍是原值，重启或配置重新载入后可能回退`,
        });
      }
      return JSON.stringify({ ok: true, message: `已将 server「${id}」设置为 enabled=${enabled}，${effect}` });
    },
  });
}

/**
 * 解析之后的规范化：id 去掉首尾空白，只剩空白的条目跳过并告警（只跳这一条，其它 server 照常）。
 * command 声明了 format，parseConfig 已去掉首尾空白，只有空白的按缺失丢掉该条；args 原样保留（空字符串也是合法的独立参数）。
 */
function normalizeServerSpec(spec: ServerSpec, logger: Logger): ServerSpec | undefined {
  const id = spec.id.trim();
  if (!id) {
    // 解析丢掉的条目不占下标，按下标报会对不上配置文件，所以报 command 帮助定位
    logger.warn(`servers 中有一条 id 只有空白（command「${spec.command}」），跳过`);
    return undefined;
  }
  return { ...spec, id };
}

async function connectServer(caps: Caps, spec: ServerSpec): Promise<void> {
  const { signal } = caps.lifecycle.use;
  // SDK 把 env 叠在它自己挑的几项宿主变量（HOME、PATH 等，不含代理变量）上起进程；代理变量按本实例的出口，配置里写的优先。
  // childEnv 的入参是空的，交回的只有出口写上的代理变量，值都是字符串
  const transport = new StdioClientTransport({
    command: spec.command,
    args: spec.args,
    env: { ...(caps.network.use.childEnv({}) as Record<string, string>), ...spec.env },
  });

  const { name } = caps.paths.present ? caps.paths.use : DEFAULT_APP_NAMES;
  const client = new Client({ name: `${name}-mcp-client`, version: '0.1.0' }, { capabilities: {} });

  // 握手与列工具随停用或停机中止（握手中止时 SDK 自己关掉子进程）。SDK 给传入的 signal 挂 abort 监听且从不摘除，
  // 直接传长寿的 lifecycle.signal 会逐次累积监听器：这里经本段专用的 controller 桥接，结束时摘掉桥
  const bridge = new AbortController();
  const onAbort = (): void => bridge.abort(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    await client.connect(transport, { signal: bridge.signal });
    caps.logger.use.info(`MCP server「${spec.id}」已连接 (${spec.command} ${spec.args.join(' ')})`);

    // 连接生命周期：激活关闭时关闭。握手跨 await，关闭可能已开始——迟到的清理仍会被执行
    caps.lifecycle.use.onDispose(async () => {
      try {
        await client.close();
        caps.logger.use.info(`MCP server「${spec.id}」已关闭`);
      } catch (err) {
        caps.logger.use.debug(`关闭 MCP server「${spec.id}」抛错（已忽略）:`, err);
      }
    });

    await bridgeClientToTools({ tools: caps.tools.use, logger: caps.logger.use }, client, spec, bridge.signal);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * 把一个已连接的 MCP Client 上暴露的所有工具桥接进 Aalis ToolService。
 * 导出以便集成测试直接传入 InMemoryTransport 配对的 client；spec 只用到 id 与 visibility（缺省只有 owner）。
 */
export async function bridgeClientToTools(
  caps: BridgeCaps,
  client: Client,
  spec: Pick<ServerSpec, 'id'> & Partial<ServerSpec>,
  signal?: AbortSignal,
): Promise<void> {
  // 照 nextCursor 一页页取到没有为止（空串也是有效的游标）。调用按名字认，同名的是同一个工具，只登记一次
  const mcpTools = new Map<string, ToolMeta>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  try {
    do {
      if (cursor !== undefined) {
        // 页数由远端说了算，要有个头
        if (cursors.has(cursor)) throw new Error('交回了用过的游标');
        cursors.add(cursor);
        if (cursors.size === MAX_TOOL_PAGES) throw new Error(`超过 ${MAX_TOOL_PAGES} 页`);
      }
      const page = await client.listTools(cursor === undefined ? undefined : { cursor }, { signal });
      for (const tool of page.tools) mcpTools.set(tool.name, tool);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
  } catch (err) {
    // 第一页就取不到的算连不上；后面的页取不到时，已取到的照常登记
    if (cursor === undefined || signal?.aborted) throw err;
    caps.logger.warn(`MCP server「${spec.id}」的工具表没有取完，只登记已取到的 ${mcpTools.size} 个工具:`, err);
  }
  caps.logger.info(`  发现 ${mcpTools.size} 个工具`);

  const toolNames = registeredNames(spec.id, [...mcpTools.keys()]);
  for (const t of mcpTools.values()) {
    const toolName = toolNames.get(t.name) as string;
    const parameters = normalizeParameters(t.inputSchema);
    // 远端工具多久结束不可知：等多久由执行器的让出时限管，停只认执行器给这次调用的中止信号。参数表里已有执行器
    // 参数名的，执行器不会让出，不声明可转后台，请求超时照 SDK 默认（60 秒）
    const taken = takenBackgroundParams(parameters);
    if (taken.length > 0) {
      caps.logger.warn(`MCP 工具 ${toolName} 的参数表里已有 ${taken.join('、')}，不转后台，请求超时照 SDK 默认`);
    }
    const yieldable = taken.length === 0;

    const definition: ToolDefinition = {
      type: 'function',
      function: {
        name: toolName,
        description: t.description ?? `[MCP ${spec.id}] ${t.name}`,
        parameters,
      },
    };

    caps.tools.register({
      definition,
      groups: [`mcp:${spec.id}`],
      policy: { level: TIER_LEVEL[spec.visibility ?? 'owner'], confirm: true },
      // 服务端写明只读的才同时做；写错了只影响同一步里几次的先后，要不要批不看它
      ...(t.annotations?.readOnlyHint && { parallel: true }),
      ...(yieldable ? { background: {} } : {}),
      handler: async (args, ctx) => {
        try {
          // 中止时 SDK 向服务端发 notifications/cancelled。可转后台的请求超时取 setTimeout 能表示的最大值：
          // SDK 默认的 60 秒会把长任务截断，传 Infinity 又会被 Node 当成 1 毫秒
          const result = await client.callTool({ name: t.name, arguments: args }, undefined, {
            signal: ctx.signal,
            ...(yieldable ? { timeout: MAX_TIMEOUT_MS } : {}),
          });
          return formatToolResult(result, `${spec.id}/${t.name}`, ctx.acceptsImages === true);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // 请求发出后没等到应答：被停与到时 SDK 都按 RequestTimeout 报，等的时候连接断了按 ConnectionClosed 报。
          // 没连上的（Not connected）没有发出，远端拒掉的有明确的应答
          const unanswered =
            err instanceof McpError &&
            (err.code === ErrorCode.RequestTimeout || err.code === ErrorCode.ConnectionClosed);
          const executed = unanswered ? '（可能已经执行，先查再决定要不要重发）' : '';
          return JSON.stringify({ error: `MCP 调用 ${spec.id}/${t.name} 失败：${msg}${executed}` });
        }
      },
    });

    caps.logger.debug(`  - 工具已注册: ${toolName}`);
  }
}

/** 一台服务器的工具表最多取几页 */
const MAX_TOOL_PAGES = 100;

/** 工具名最长几个字符（OpenAI 限制） */
const TOOL_NAME_LIMIT = 64;

/**
 * MCP 工具名可能含 OpenAI tool-name 不允许的字符（如 '/'、'.'），统一映射为下划线。
 * 同时去重多余下划线，截断到 {@link TOOL_NAME_LIMIT}。
 */
function sanitizeToolName(raw: string): string {
  let s = raw.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_');
  if (s.length > TOOL_NAME_LIMIT) s = s.slice(0, TOOL_NAME_LIMIT);
  return s;
}

/**
 * 一台服务器的各个工具登记成什么名字：原名到登记的名字，两两不同。转换（{@link sanitizeToolName}）之后同名的几个里，原名按
 * UTF-16 码元序排最前的用转换后的名字，其余在后面接 `_` 与原名的散列、前面截短到合起来不超过上限；接出来的恰好又有人用时换一个
 * 散列。先后只看原名，所以同一份工具表不论交来的次序，每次得出的名字都一样；不重名的就是转换后的名字。服务器 id 里有英文字母、数字、
 * 连字符以外的字符，或太长的，前面带上 id 的散列：几台服务器的 id 转换之后一样，或一台的 id 接上工具名恰好是另一台的 id 接上它的工具名
 * （`git` 的 `hub_search` 与 `git_hub` 的 `search`）时，各有各的名字
 */
function registeredNames(serverId: string, originals: readonly string[]): Map<string, string> {
  const plain = `mcp_${serverId}_`;
  const own = !serverId.includes('_') && sanitizeToolName(plain) === plain;
  const prefix = own ? plain : `mcp_${fingerprint(serverId)}_${serverId}_`;
  const convert = (original: string) => sanitizeToolName(prefix + original);
  const sorted = [...originals].sort();
  // 登记的名字到用它的原名：转换后的名字先全部占好，接散列的不会占掉别人的
  const owners = new Map<string, string>();
  for (const original of sorted) if (!owners.has(convert(original))) owners.set(convert(original), original);
  const names = new Map<string, string>();
  for (const original of sorted) {
    const converted = convert(original);
    let name = converted;
    // 散列 8 位，连同前面的 `_` 共 9 个字符
    for (let n = 0; (owners.get(name) ?? original) !== original; n++) {
      name = `${converted.slice(0, TOOL_NAME_LIMIT - 9)}_${fingerprint(`${original}${n || ''}`)}`;
    }
    owners.set(name, original);
    names.set(original, name);
  }
  return names;
}

/**
 * 把 MCP 的 inputSchema 规范化为 Aalis ToolDefinition 所需的 OpenAI parameters 形状。顶层一定是 object：SDK 取每一页时核过，
 * 有一个不是，那一页整个报错。只带 properties、required、additionalProperties 与 properties 里的 $ref 指着的 $defs、definitions；顶层的
 * oneOf、anyOf、allOf 等不带：有的模型服务不收，带上会让整份请求被拒
 */
function normalizeParameters(schema: Record<string, unknown> | undefined): ToolDefinition['function']['parameters'] {
  if (!schema || typeof schema !== 'object') {
    return { type: 'object', properties: {} };
  }
  // 空的定义表有的服务器写成 null 或 []，不是映射的不带：模型服务不收
  const definitionsAt = (key: '$defs' | 'definitions') => {
    const table = schema[key];
    return typeof table === 'object' && table !== null && !Array.isArray(table)
      ? (table as Record<string, unknown>)
      : undefined;
  };
  return {
    type: 'object',
    properties: (schema.properties as Record<string, unknown>) ?? {},
    required: Array.isArray(schema.required) ? (schema.required as string[]) : undefined,
    additionalProperties: typeof schema.additionalProperties === 'boolean' ? schema.additionalProperties : undefined,
    $defs: definitionsAt('$defs'),
    definitions: definitionsAt('definitions'),
  };
}

interface McpCallToolResult {
  content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  isError?: boolean;
}

/**
 * MCP 工具的结果：文本块照原文，别的块写成 `[<类型>]`。这次调用的主模型能看图（acceptsImages）且结果不是错误时，带 data 与
 * mimeType 的 image 块另转成 data URL 交给主模型，文字里原位置照旧写 `[image]`；格式与体积不在这里判，由交给主模型之前的出口判
 */
function formatToolResult(result: unknown, source: string, acceptsImages: boolean): string | ToolExecutionResult {
  const r = result as McpCallToolResult;
  const images: string[] = [];
  const parts = (r.content ?? []).map(c => {
    if (c.type === 'text') return c.text ?? '';
    if (c.type === 'image' && c.data && c.mimeType) images.push(`data:${c.mimeType};base64,${c.data}`);
    return `[${c.type}]`;
  });
  const body = parts.join('\n');
  // MCP server 可信不等于它回传的内容可信——抓取型 server（fetch/search）的返回体
  // 就是外部内容，同 http_request 一样套不可信边界。错误信息不是抓取内容，不套，按工具报失败的约定放进 error。
  if (r.isError) return JSON.stringify({ error: `MCP 工具返回错误：\n${body}` });
  const content = wrapUntrustedContent(body, `MCP ${source}`);
  return acceptsImages && images.length > 0 ? { content, images } : content;
}

export default definePlugin({
  name: PLUGIN_NAME,
  displayName: t('displayName'),
  subsystem: 'tools',
  uses: {
    tools: toolsService,
    logger: loggerService,
    lifecycle: lifecycleService,
    config: configService,
    hostConfig: optional(hostConfigService),
    webui: optional(webuiServer),
    network: networkService,
    paths: optional(hostPaths),
    reach: optional(reach),
  },
  configSchema,
  apply: run,
});
