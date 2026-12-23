# plugin-mcp-server — MCP 协议服务端桥

**包名**：`@aalis/plugin-mcp-server`
**源码**：`packages/plugin-mcp-server/src/index.ts`

## 概述

把 Aalis 注册的 tools 通过 [MCP](https://modelcontextprotocol.io) 协议**反向暴露**给外部 client（Claude Desktop / Cursor 等 MCP-aware host），让外部 LLM 也能调用这些工具。

总体架构与定位见 [docs/plugins/mcp.md](mcp.md)。

## 插件声明

```ts
export default definePlugin({
  name: '@aalis/plugin-mcp-server',
  displayName: 'MCP 服务端',
  subsystem: 'tools',
  uses: { tools, logger, lifecycle, config, network, paths: optional(hostPaths) },
  apply(caps) { /* 见源码 */ },
});
```

## 传输

HTTP + SSE。Aalis 是常驻进程，stdio 已被日志占用，因此不使用 stdio 传输。

- SSE endpoint: `http://<bind>:<port>/sse`
- POST messages: `http://<bind>:<port>/messages?sessionId=<这条连接的会话>`，整个地址由 SSE 流的第一条消息（`endpoint` 事件）给出

> 本插件同一时间只维护一个活跃 SSE 连接：带对令牌的新 `GET /sse` 会关闭旧连接；没有活跃连接时 `POST /messages` 返回 409，带的 `sessionId` 不是当前连接的（被挤掉的客户端发来的、没带的）返回 404，都不执行。

监听经网络服务的 `serve` 开（见 [network 服务](../services/network.md)），网络服务是必需依赖，它不在时本插件不起。监听失败时激活失败，插件状态写明原因：端口被占时是系统的报错（如 `EADDRINUSE`）；`bind` 不是本机回环地址、网络服务又没打开「允许监听本机以外的地址」时，是网络服务的原话「监听地址 \<bind> 不是本机回环地址：先在网络出口的「入站」里打开「允许监听本机以外的地址」。」。

## 配置

```yaml
plugins:
  "@aalis/plugin-mcp-server":
    port: 7861
    bind: 127.0.0.1
    token: "<至少 32 个可见 ASCII 字符的随机串>"   # 密钥：启动时移进 secrets.yaml
    toolGroups:               # 白名单分组（空数组或 ['*'] = 全部允许）
      - search
      - system
    maxLevel: 0               # 只暴露门槛不高于它的工具；只有 owner 的一律不暴露
```

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `port` | number | `7861` | 监听端口：必须 1-65535；非法值会报错不启动。要暂停服务请在「插件列表」里停用本插件。 |
| `bind` | string | `'127.0.0.1'` | 监听地址。缺省只有本机连得上，不要随便暴露到公网。本机回环以外的地址要先在网络服务的「入站」里打开「允许监听本机以外的地址」 |
| `token` | string（密钥，必填） | 无 | 访问令牌：外部 MCP 客户端要在请求头带上 `Authorization: Bearer <令牌>`。至少 32 个可见 ASCII 字符、不含空白，可用 `openssl rand -hex 32` 生成 |
| `toolGroups` | multiselect | `[]` | 允许的工具分组：分组名的字符串数组；空列表或 `['*']` = 暴露所有分组的工具（仍受「最高暴露门槛」约束）。非数组或含对象、布尔成员时拒绝激活；数字成员转换为字符串分组名，仍按白名单匹配。`null` 按缺省空数组处理。 |
| `maxLevel` | number | `0` | 最高暴露门槛：只暴露普通门槛是数、且不高于它的工具；只有 owner 能用的工具（碰本机的工具等）一律不暴露。整数，不小于 0，非法值拒绝激活 |

`token` 是密钥，存进密钥存储，WebUI 不回显；连 `/sse` 与 `/messages` 都要带它（见下文「安全边界」）。没填时插件标待配置、不监听。

## 安全边界

- **`ListTools` 与 `CallTool` 共用同一个暴露判定**（处处可见 + 门槛不高于 `maxLevel` + toolGroups 白名单）：client 按工具名直接调用未暴露的工具时，返回错误 `工具不可用或未暴露：<工具名>`。登记时没写分组的工具在 `other`（其他）分组里；只为找工具的（`search_tools`）没有分组，toolGroups 列了具体的分组时不会暴露。MCP 的调用不在任何项目工作区里，只限某个场所的工具不暴露。暴露面只由这里的配置管，不看哪个会话的工具分组与单个工具的开关；要在所有入口都禁掉一个工具，用权限插件的全局禁用（`deniedCapabilities`）。工具名写露出的：同名的几条里排在后面的写 `名字_hash`（见 [api-tools](../api/api-tools.md#同名场所与让位)），调用按露出的名字或这个写法都认。
- 工具执行仍经 `ToolService.execute`。工具没做成时（结果带 `error`，或命令类工具的退出码不为 0，与会话里的工具卡同一个判据）回应带 `isError: true`，正文照交。若加载了 [plugin-authority](plugin-authority.md)，其注入的 ExecutionGuard（权限守卫）同样生效：MCP 调用以 platform `mcp`、userId `mcp-client` 身份参与等级裁决，因此暴露了的工具门槛高于这个身份的等级时仍被拒；这些调用不在由入站消息驱动的回合里，出不了审批卡：要确认的直接被拒。
- 每个请求都要带 `Authorization: Bearer <token>`，否则回 401，带 `WWW-Authenticate: Bearer`（令牌不对时加 `error="invalid_token"`），不建会话，也不挤掉已经连上的客户端。这是静态 Bearer 令牌，不是 MCP 规范的 OAuth 授权：只会走 OAuth、配不了请求头的客户端连不上，会以 OAuth 发现或注册失败报错。
- 令牌之前，主机名与来源先由网络服务在入站时核对，不过的不交给本插件，带着对的令牌也一样：`Host` 的主机名要是 IP 地址、`localhost`、监听地址或网络服务「入站」的主机白名单里的一项，否则回 421；带 `Origin` 的改状态请求（`POST /messages`）要与 `Host` 同源，否则回 403；两种回应的正文是纯文本。MCP 客户端不带 `Origin`，按 IP 或 `localhost` 连照常；经域名或反向代理连时，把主机名加进主机白名单。

## 外部 client 配置示例

以支持 HTTP+SSE 传输、能配请求头的 MCP client 为例（令牌是静态 Bearer 令牌，不走 OAuth；各 host 配置格式不同，以其文档为准；只认 URL 的客户端可以经能加请求头的本地桥接转发）：

```json
{
  "mcpServers": {
    "aalis": {
      "type": "sse",
      "url": "http://127.0.0.1:7861/sse",
      "headers": { "Authorization": "Bearer <令牌>" }
    }
  }
}
```

## 工具调用上下文

MCP 协议不传 session / user 概念，server 每次调用注入合成 `ToolCallContext`：

```ts
{ sessionId: 'mcp-server', userId: 'mcp-client', platform: 'mcp', people: [{ platform: 'mcp', userId: 'mcp-client' }] }
```

调用另带中止信号，在客户端取消这次调用（`notifications/cancelled`；连接断开、被新连接挤掉时 SDK 同样中止在途的请求）或本插件停用、重载时断开：被调的工具随之停下（如命令被杀、发出的请求中止）。

所有 MCP 调用共用上述固定的 sessionId/userId，工具无法区分不同的外部 client：依赖 `sessionId` 做权限隔离的工具，要自行处理 `platform === 'mcp'` 的调用。这一轮的人是 `mcp:mcp-client` 一个人，权限守卫按这个身份裁决，声明了 `touches` 的工具在处理函数交判定时同样经守卫、出不了卡。本机文件按这个身份判；对别的会话做事按会话判，这个固定的会话不在会话表里：按会话 id 指的目标判不出、做不了，按群号或 QQ 号指的目标按范围外判（普通门槛）。

## 依赖

- `@modelcontextprotocol/sdk` ^1.29.0
- uses required：`tools`、`logger`、`lifecycle`、`config`、`network`（监听端口经它开）
- uses optional：`paths`（`@aalis/api-host-paths`）：自报的服务端名字是 `<应用名>-mcp-server`（宿主不提供时应用名是 `aalis`）

## 已知限制

- 仅支持 HTTP/SSE 传输，不提供 stdio 模式。
- 同一时间仅支持一个 SSE 连接（实现限制）。
- CallTool 仅返回工具结果的文本部分，工具返回的图片（images）不经 MCP 透传。
