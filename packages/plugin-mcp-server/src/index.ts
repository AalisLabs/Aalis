/**
 * @aalis/plugin-mcp-server
 *
 * 反向 MCP 桥：把 Aalis 注册的 tools 通过 MCP 协议暴露给外部 client
 * （Claude Desktop / Cursor / 其他 MCP-aware app）。
 *
 * 传输方式：HTTP + SSE（Aalis 是常驻进程，stdio 已被日志占用）。
 * 外部 client 通过 SSE URL 连接。
 *
 * 安全考虑：
 * - 只暴露门槛不高于 config.maxLevel 的工具（缺省 0）；只有 owner 的（碰本机的工具等）一律不暴露
 * - config.toolGroups 白名单：仅暴露指定分组（空数组=全部允许）
 * - config.bind 默认 127.0.0.1（仅本机访问）；监听经网络服务，绑本机以外的地址要网络服务允许，请求先由它核对主机名与来源
 * - 每个请求要带 Authorization: Bearer <token>（必填的密钥字段），不对回 401
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DEFAULT_APP_NAMES, hostPaths } from '@aalis/api-host-paths';
import { network } from '@aalis/api-network';
import {
  exitCodeOf,
  type ToolCallRequest,
  type ToolService,
  toolFailed,
  tools as toolsService,
} from '@aalis/api-tools';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import {
  type BoundOf,
  config as configService,
  definePlugin,
  lifecycle as lifecycleService,
  logger as loggerService,
  optional,
} from '@aalis/core';
import { type ConfigOf, configError, defineConfig, parseConfig } from '@aalis/schema-config';
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { t } from './texts.js';

const configSchema = defineConfig({
  port: {
    type: 'number',
    label: t('portLabel'),
    description: t('portDescription'),
    default: 7861,
    min: 1,
    max: 65535,
    integer: true,
    onInvalid: 'error',
  },
  bind: { type: 'string', label: t('bindLabel'), default: '127.0.0.1', onInvalid: 'error' },
  token: {
    type: 'string',
    label: t('tokenLabel'),
    description: t('tokenDescription'),
    required: true,
    secret: true,
    onInvalid: 'error',
    // 持有令牌就能调暴露的工具，防猜靠令牌够长：32 个字符起，与 webui-server 的固定口令同一下限；要放进请求头，只收可见 ASCII
    validate: value => (/^[\x21-\x7E]{32,}$/.test(String(value)) ? undefined : t('tokenInvalid')),
  },
  toolGroups: {
    type: 'multiselect',
    label: t('toolGroupsLabel'),
    description: t('toolGroupsDescription'),
    dynamicOptions: 'toolGroups',
    allowCustom: true,
    default: [],
    onInvalid: 'error',
  },
  maxLevel: {
    type: 'number',
    label: t('maxLevelLabel'),
    description: t('maxLevelDescription'),
    integer: true,
    min: 0,
    default: 0,
    onInvalid: 'error',
  },
});
type Config = ConfigOf<typeof configSchema>;

/** 带了 Bearer 令牌、令牌却不对 */
const WRONG_TOKEN = '令牌不对';

/**
 * 请求带的令牌对不对：Authorization 要是「Bearer <令牌>」（方案名不分大小写，后面的空格可以不止一个）。不对时交回原因（写进
 * debug 日志，不含令牌），对时为 undefined。两边先取 SHA-256 摘要再定时比较，耗时与令牌的内容和长度无关
 */
function rejectReason(header: string | undefined, token: string): string | undefined {
  if (!header) return '没带 Authorization';
  const given = /^bearer +(.+)$/i.exec(header)?.[1];
  if (given === undefined) return '方案不是 Bearer';
  const digest = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(digest(given), digest(token)) ? undefined : WRONG_TOKEN;
}

const uses = {
  tools: toolsService,
  logger: loggerService,
  lifecycle: lifecycleService,
  config: configService,
  network,
  /** 自报的名字按应用名派生；缺席时按缺省 */
  paths: optional(hostPaths),
};
type Caps = BoundOf<typeof uses>;

async function run({ tools, logger, lifecycle, config: rawConfig, network, paths }: Caps): Promise<void> {
  const config: Config = parseConfig(configSchema, rawConfig.use, logger.use);
  if (!config.bind.trim()) throw configError(t('bindEmpty'));

  // SSE 同时只支持一个活跃连接（本实现的限制）；新连接挤掉旧的
  let currentTransport: SSEServerTransport | undefined;
  let mcpServer: McpServer | undefined;

  async function serveRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      // 不拿 Host 拼 base：这段代码根本不用 host，而畸形/空 Host（`Host:` 解析成空字符串，
      // 空串非 nullish、?? 兜不住）会让 base 退化成 'http://' 并抛 ERR_INVALID_URL。
      const url = new URL(req.url ?? '/', 'http://localhost');
      await handle(req, res, url);
    } catch (err) {
      // 回调是 async 且这里是它唯一的出口：漏一个异常就是一条 unhandledRejection，
      // 而 runtime 的处理器会判致命并结束进程（webui 走 express 自带兜底，这条没有）。
      logger.use.warn(`MCP 请求处理失败: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'internal' }));
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const rejected = rejectReason(req.headers.authorization, config.token);
    if (rejected) {
      logger.use.debug(`MCP 请求未通过认证（${rejected}）：${req.method} ${url.pathname}`);
      // RFC 6750 第 3.1 节：只有令牌不对时质询带错误码，没带认证信息、方案不支持时不带
      const challenge = rejected === WRONG_TOKEN ? 'Bearer error="invalid_token"' : 'Bearer';
      res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': challenge });
      res.end(JSON.stringify({ error: 'invalid_token', error_description: 'missing or invalid bearer token' }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/sse') {
      // 每条新连接按当前提供者构建：工具服务换人之后连上来的 client 直接用新实例。
      // 提供者短暂缺席（换人的空档）时不建会话，让 client 重连。
      if (!tools.present) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'tools service unavailable' }));
        return;
      }
      const toolService = tools.use;

      // 新 SSE 连接
      if (currentTransport) {
        try {
          await currentTransport.close();
        } catch {
          /* ignore */
        }
      }
      const transport = new SSEServerTransport('/messages', res);
      currentTransport = transport;

      mcpServer = buildMcpServer(toolService, config, (paths.present ? paths.use : DEFAULT_APP_NAMES).name);
      await mcpServer.connect(transport);
      logger.use.info('MCP client 已通过 SSE 连接');

      req.on('close', () => {
        if (currentTransport === transport) {
          currentTransport = undefined;
          mcpServer = undefined;
          logger.use.info('MCP client 已断开');
        }
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/messages') {
      if (!currentTransport) {
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'no active SSE session' }));
        return;
      }
      // 被挤掉的客户端还会按自己那条连接的地址发来：不执行，否则结果写进当前连接的流、发给了别的客户端
      if (url.searchParams.get('sessionId') !== currentTransport.sessionId) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'session not found' }));
        return;
      }
      await currentTransport.handlePostMessage(req, res);
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  }

  const httpServer = await network.use.serve({ host: config.bind, port: config.port }, { request: serveRequest });

  logger.use.info(
    `MCP server 监听 http://${config.bind}:${config.port}/sse (maxLevel=${config.maxLevel}, groups=${config.toolGroups.length === 0 ? '*' : config.toolGroups.join(',')})`,
  );

  lifecycle.use.onDispose(async () => {
    if (currentTransport) {
      try {
        await currentTransport.close();
      } catch {
        /* ignore */
      }
    }
    await new Promise<void>(resolve => {
      httpServer.close(() => resolve());
      // close() 只关闲着的连接，客户端开着却还没发请求的连接要等对端自己断：一并断开，停用不等它们
      httpServer.closeAllConnections();
    });
    logger.use.info('MCP server 已停止');
  });
}

/**
 * 构造一个 MCP server 实例并装好 ListTools / CallTool 路由，自报的名字是 `<name>-mcp-server`（name 是应用名）。
 * 不绑定 transport；调用方负责 `server.connect(transport)`。
 * 导出以便集成测试通过 InMemoryTransport 直连，避开 HTTP/SSE 层。
 */
export function buildMcpServer(
  tools: ToolService,
  config: Pick<Config, 'maxLevel' | 'toolGroups'>,
  name: string,
): McpServer {
  const server = new McpServer({ name: `${name}-mcp-server`, version: '0.1.0' }, { capabilities: { tools: {} } });

  // 暴露策略（处处可见 + 门槛不高于 maxLevel + toolGroups 白名单）：ListTools 与 CallTool 必须共用同一谓词，
  // 否则分组限制只在发现期生效、执行期可被知道工具名的 client 绕过。本服务端的调用不在任何项目工作区里，限场所的工具不给
  const groupFilter = new Set(config.toolGroups);
  const isExposed = (t: ReturnType<ToolService['getAll']>[number]): boolean => {
    if (t.place !== undefined) return false;
    if (t.policy.level === 'owner' || t.policy.level > config.maxLevel) return false;
    if (groupFilter.size > 0 && !groupFilter.has('*') && !t.groups.some(g => groupFilter.has(g))) return false;
    return true;
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const filtered = tools.getAll().filter(isExposed);

    // 需要拿 definition 才能给出 parameters。暴露与否已由 isExposed 裁决，这里只为查 parameters：取全部分组的，不按会话的开关。
    // 定义与列出的名字都是露出的
    const defMap = new Map(
      tools.getDefinitions({ selection: { groups: ['*'], switches: {} } }).map(d => [d.function.name, d]),
    );

    return {
      tools: filtered.map(t => {
        const def = defMap.get(t.exposed);
        return {
          name: t.exposed,
          description: t.description,
          inputSchema: (def?.function.parameters as Record<string, unknown>) ?? {
            type: 'object',
            properties: {},
          },
        };
      }),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const toolName = request.params.name;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;

    // 二次安全检查：即便 listTools 已过滤，CallTool 仍用同一 isExposed 重新校验
    // （含门槛与 toolGroups 白名单），防 client 按名直调未暴露的工具。按露出的名字或 alias 找，与执行器找的是同一条
    const all = tools.getAll().filter(t => t.place === undefined);
    const meta = all.find(t => t.exposed === toolName) ?? all.find(t => t.alias === toolName);
    if (!meta || !isExposed(meta)) {
      return {
        content: [{ type: 'text', text: `工具不可用或未暴露：${toolName}` }],
        isError: true,
      };
    }

    // 这一轮的人是 MCP 客户端自己：等级按 mcp:mcp-client 这个身份裁决。
    // 中止信号：客户端取消这次调用（notifications/cancelled）时断开；连接断开、被新连接挤掉、本插件停下时关掉连接，SDK 同样
    // 中止在途的请求
    const client = { platform: 'mcp', userId: 'mcp-client' };
    const callCtx: ToolCallRequest = { sessionId: 'mcp-server', ...client, people: [client], signal: extra.signal };

    try {
      const { content } = await tools.execute(toolName, args, callCtx);
      // MCP 侧只透传文本：工具交给主模型看的图（images）是 agent 回合内的载荷，不在此暴露。执行器把抛错与拒绝写成带 error 的
      // 结果，不抛出：失败与否看结果
      return {
        content: [{ type: 'text', text: content }],
        isError: toolFailed(content, exitCodeOf(meta.display, content)),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: [{ type: 'text', text: `执行失败：${msg}` }], isError: true };
    }
  });

  return server;
}

export default definePlugin({
  name: '@aalis/plugin-mcp-server',
  displayName: t('displayName'),
  subsystem: 'tools',
  configSchema,
  uses,
  apply: run,
});
