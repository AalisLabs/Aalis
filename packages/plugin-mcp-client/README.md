# plugin-mcp-client

作为 [MCP (Model Context Protocol)](https://modelcontextprotocol.io) **client** 连接外部 MCP servers（通过 stdio），把它们暴露的 tools 包装注册到 Aalis 的 `ToolService`，让 Aalis agent 可以直接调用外部生态的工具。

## 接入要点

- 每个 server 在 config 中独立一项（`id` / `command` / `args` / `env`）
- 工具名会加前缀 `mcp_<server-id>_<tool-name>` 避免与本地工具命名冲突
- 每个 server 注册一个工具分组 `mcp:<server-id>`，可在 platform 配置中按需启用
- `lifecycle.onDispose` 注册了 client 关闭回调，插件卸载时自动断开
- 工具档位默认 `owner`（只有 owner），不看 MCP 工具自报的注解。server 级 `visibility` 可显式定为
  `public`（0 级）/ `sensitive`（1 级）/ `restricted`（2 级）
- 桥进来的工具一律要确认（远端做什么插件看不见），由够门槛的人批，owner 可在权限页逐个关掉

## 配置示例

```yaml
plugins:
  "@aalis/plugin-mcp-client":
    servers:
      - id: github
        command: npx
        args: ["-y", "@modelcontextprotocol/server-github"]
        env:
          GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_xxx"
        enabled: true

      - id: fs
        command: npx
        args: ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/allowed/dir"]
        visibility: restricted   # 文件系统访问：全部工具 2 级
```

## 依赖

- `@modelcontextprotocol/sdk`
- uses：`tools`（api-tools / plugin-tools）、`logger`、`lifecycle`、`config`、`network`（给 MCP 服务器子进程按本实例的出口写代理变量）；可选 `hostConfig`（`mcp_set_server_enabled` 经它的 `applyPluginConfig` 改配置并落盘）、`paths`（自报的客户端名字按应用名派生，`mcp_set_server_enabled` 从它取主配置文件的路径）、`reach`（`mcp_set_server_enabled` 靠它判能不能写主配置文件）、`webui`（发连不上的提示）；`hostConfig`、`paths`、`reach` 有一个不在，`mcp_set_server_enabled` 就用不了

## 注意

- `env` 声明了 `secret: true`：每个 server 的整份 `env` 算一个密钥，Node 宿主把它移进数据目录的 `secrets.yaml`，配置文件里只留引用；WebUI 不回显，要改就整份重填。token 放进 `env`，不要写进 `args`（连接成功时的日志会写出全部 `args`）
- `args` 必须是字符串数组、`env` 必须是映射；缺省时分别补 `[]` / `{}`。显式形态错误或任一成员不能转为字符串时，该 server 记录警告且不启动，其他 server 不受影响；合法的空字符串参数会原样传递
- 缺少 `id` 或 `command` 的条目记录警告并跳过，其它 server 不受影响
- `enabled` 不是布尔值、`visibility` 不在四档选项中时，同样跳过该 server
- 有一个工具的 `inputSchema` 顶层不是 `type: 'object'` 时（不合 MCP 协议），它所在的那一页取不到：在第一页的，这台服务器按连不上处理，它的工具一个都不登记；在后面的页的，已取到的照常登记
- 工具名超过 64 字符（OpenAI 限制）会被截断
- 非法字符（`/` `.` 等）会被替换为下划线
- 同一台服务器里转换之后同名的工具，只有一个用转换后的名字，其余在后面接原名的散列
