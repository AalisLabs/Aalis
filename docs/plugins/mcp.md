# MCP 接入

Aalis 既可以**作为 MCP client** 接入外部生态的工具（GitHub / Filesystem / Playwright 等），也可以**作为 MCP server** 把自身工具暴露给 Claude Desktop / Cursor 等外部 host。

两侧实现位于：

- [packages/plugin-mcp-client](https://github.com/AalisLabs/Aalis/tree/main/packages/plugin-mcp-client) — Aalis as client（通过 stdio 连接外部 server）
- [packages/plugin-mcp-server](https://github.com/AalisLabs/Aalis/tree/main/packages/plugin-mcp-server) — Aalis as server（通过 HTTP/SSE 反向暴露）

## 为什么 1:1 桥接成本极低

Aalis 内部的 `ToolService` 抽象与 MCP 协议是同构的：

| Aalis 概念                                        | MCP 概念             |
| ------------------------------------------------- | -------------------- |
| `ToolDefinition` (OpenAI shape, parameters=JSON Schema) | `tool` (inputSchema) |
| `ToolService.execute(name, args, ctx)`            | `tools/call`         |
| `RegisteredTool.policy`                           | client 侧按 server 配的档位定门槛（缺省只有 owner），一律要确认 |
| 服务描述符 / `ServiceSelection`                   | MCP capabilities     |

因此两侧只是适配层薄壁封装（client ~200 行；server ~230 行）。

## 安全边界

- **plugin-mcp-client**：外部 server 是不受信任的第三方进程，工具档位默认 `owner`（只有 owner），不看工具自报的注解。确认纯查询类 server 才显式放宽为 `public`（0 级）。桥进来的工具一律要确认，由够门槛的人批，owner 可在权限页逐个关掉
- **plugin-mcp-server**：每个请求要带令牌（Authorization: Bearer），默认 `bind: 127.0.0.1` + `maxLevel: 0`，`ListTools` 与 `CallTool` 两端都只留门槛不高于 `maxLevel` 的工具（只有 owner 的一律不暴露）；工具执行仍走 Aalis 完整能力统一闸

## 工具命名

Client 端工具名采用 `mcp_<server-id>_<tool-name>` 前缀避免冲突；非法字符（`/`、`.`）替换为 `_`；超长截断到 64 字符（OpenAI 限制）。server-id 里有英文字母、数字、连字符以外的字符（中文、`.`、下划线等）的，前面加上它的散列：`my.server` 的 `search` 是 `mcp_<散列>_my_server_search`。

## Agent 触发路径

**MCP 工具在 Aalis 内部就是普通工具**——没有任何特殊代码路径。一旦 plugin-mcp-client 完成 `bridgeClientToTools()` 把远端工具注册到 `ToolService`：

1. **LLM tool-calling 阶段**：agent（如 plugin-agent）在 `tools.present` 时调用 `tools.use.getDefinitions({ groups })` 拼装 `tools` 参数发给模型；MCP 工具与 `file_read` / `exec` 等本地工具混在同一个数组里返给 LLM
2. **执行阶段**：LLM 返回 `tool_call { name: 'mcp_<id>_<tool>', arguments }` → `ToolService.execute()` 找到注册的 handler → handler 内部走 MCP `client.callTool({...})` → 远端 server 返回 content → 文本化后回到 agent
3. **权限/安全**：工具门槛由 server config 的档位按条目设置（默认 `owner`，只有 owner），一律要确认，执行前会走 Aalis 标准的 ExecutionGuard

也就是说：**agent 既不知道也不需要知道**这条工具是不是来自 MCP。配置上线后无需修改任何 agent 代码。

反向（plugin-mcp-server）同理：外部 Claude Desktop / Cursor 通过 SSE 看到的就是符合 MCP 规范的 `tools/list` 与 `tools/call`，背后是 Aalis ToolService 的过滤视图。

## 配置示例

详见各插件 README：
- [packages/plugin-mcp-client/README.md](https://github.com/AalisLabs/Aalis/blob/main/packages/plugin-mcp-client/README.md)
- [packages/plugin-mcp-server/README.md](https://github.com/AalisLabs/Aalis/blob/main/packages/plugin-mcp-server/README.md)

## 测试与验证

集成测试位于 [test/plugins/mcp.test.ts](https://github.com/AalisLabs/Aalis/blob/main/test/plugins/mcp.test.ts)，使用 SDK 自带的 `InMemoryTransport.createLinkedPair()` 在同一进程内创建一对相连的 client 与 server，**无需子进程**即可端到端覆盖：

- mcp-server：`buildMcpServer` 通过 in-memory transport 返回工具列表、调用工具、过滤门槛高于 `maxLevel` 的工具
- mcp-client：`bridgeClientToTools` 将远端工具按 `mcp_<id>_<tool>` 命名注册到 ToolService、callTool 链路透传

两个内部 helper 均显式 export 以便测试与第三方扩展复用。
