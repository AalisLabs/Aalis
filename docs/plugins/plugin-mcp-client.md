# plugin-mcp-client — MCP 协议客户端桥

**包名**：`@aalis/plugin-mcp-client`
**源码**：`packages/plugin-mcp-client/src/index.ts`

## 概述

作为 [MCP (Model Context Protocol)](https://modelcontextprotocol.io) **client**，通过 stdio 连接外部 MCP server（如 `@modelcontextprotocol/server-github`、`server-filesystem`、`server-playwright` 等），把这些 server 暴露的 tools 注册进 Aalis 的 `ToolService`，供 agent 直接调用外部工具。

总体架构与定位见 [docs/plugins/mcp.md](mcp.md)。

## 插件声明

```ts
export default definePlugin({
  name: '@aalis/plugin-mcp-client',
  uses: {
    tools,
    logger,
    lifecycle,
    config,
    hostConfig: optional(hostConfig),
    webui: optional(webuiServer),
    network,
    paths: optional(hostPaths),
    reach: optional(reach),
  },
  apply(caps) { /* 见源码 */ },
});
```


## 配置

```yaml
plugins:
  "@aalis/plugin-mcp-client":
    servers:
      - id: github
        command: npx
        args: ["-y", "@modelcontextprotocol/server-github"]
        env:
          GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_xxx"
        enabled: true            # 可省略，默认 true
        visibility: owner        # owner | public | sensitive | restricted（默认 owner，只有 owner）

      - id: fs
        command: npx
        args: ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/dir"]
        visibility: restricted   # 文件系统访问：全部工具 2 级
```

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `servers` | array | `[]` | MCP 服务器列表：通过 stdio 连接的 MCP 服务器。每条目至少需要 id 与 command；安全级别按需调整。 |

条目里的 `args` 是字符串数组（schema 类型 `list`，每项一个参数，可含空格或为空串），`env` 是 `KEY: VALUE` 映射（schema 类型 `map`），两者中不加引号的有限数字按字符串处理。

`env` 声明了 `secret: true`，每个 server 的整份 `env` 算一个密钥：Node 宿主把它移进数据目录的 `secrets.yaml`，配置文件里只留引用（第一个键是 `@aalis/plugin-mcp-client.servers.env`，其后的依次加 `-2`、`-3`；空的 `env` 不算密钥，原样留着），WebUI 不回显变量名与值，要改就整份重填。token 等凭据放进 `env`，不要写进 `args`：连接成功时的日志会写出 `command` 与全部 `args`。存放规则见 [运行态与配置文档](../core/config.md#密钥配置)。

MCP 服务器子进程的环境：SDK 只取宿主的 `HOME`、`LOGNAME`、`PATH`、`SHELL`、`TERM`、`USER`，叠上插件给的变量。插件给的是网络服务按本实例的出口写的代理变量（见 [network 服务](../services/network.md) 的 `childEnv`：经代理出口时有 `HTTP_PROXY`、`HTTPS_PROXY` 等与 `NO_PROXY`，直连时没有），再叠上条目的 `env`，`env` 里写了同名变量的以写的为准。宿主环境里的代理变量不传给 MCP 服务器。

条目按 schema 逐项解析，问题都记录警告：

- 缺少 `id` 或 `command`（含空串），或其中之一只有空白的条目跳过，其它 server 不受影响。`id` 与 `command` 去掉首尾空白后使用。
- `command` 写命令名（按 PATH 查找）或绝对路径（schema 声明 `format: 'executable'`）。写法判定忽略首尾空白：带前导空格的绝对路径照常通过，去掉空白后使用；写成相对路径的条目跳过并告警，其它 server 照常工作。`args` 原样传给命令，参数里的文件路径请写绝对路径：宿主进程的 cwd 不带语义。
- 缺省的 `args` / `env` 分别补 `[]` / `{}`；显式给出错误形态，或数组、映射中有不能转换为字符串的成员时，整条 server 跳过，绝不截短参数后启动。
- `visibility` 不是四个取值之一、`enabled` 不是布尔值时，整条 server 跳过。

## 行为

- 每个 server 是一个独立子进程，stdio 传输。
- 工具名映射为 `mcp_<server-id>_<tool-name>`：`[a-zA-Z0-9_-]` 以外的字符替换为 `_`，连续下划线合并为一个，超过 64 字符截断（OpenAI 工具名限制）。`<server-id>` 里有英文字母、数字、连字符以外的字符（中文、`.`、下划线等），或太长时，前面加上原来的 id 的 8 位散列，如 `my.server` 的 `search` 是 `mcp_<散列>_my_server_search`：几台服务器的 id 转换之后一样，或 `git` 的 `hub_search` 与 `git_hub` 的 `search` 拼出来一样时，各有各的名字。同一台服务器里转换之后同名的几个，原名按码元序排最前的用转换后的名字，其余在后面接 `_` 与原名的 8 位散列（前面截短到合起来不超过 64 字符），各是各的工具；先后只看原名，同一份工具表每次得出的名字都一样。
- 工具分组：`mcp:<server-id>` —— 可在 platform 配置中按需启用/停用。
- 工具表分页给的，照 `nextCursor` 一页页取到没有为止，最多 100 页；后面的页取不到、交回用过的游标或超过 100 页时停下、记一条警告，已取到的照常登记（第一页就取不到的算连不上）。同一个原名只登记一次。
- 参数表只带 `inputSchema` 顶层的 `properties`、`required`、`additionalProperties`（布尔的）、`$defs` 与 `definitions`，别的键（如 `oneOf`、`anyOf`、`allOf`）不带：有的模型服务不收，带上会让整份请求被拒。用 `$ref` 指着定义的参数，执行器不核它的内容，由远端核。
- 有一个工具的 `inputSchema` 顶层不是 `type: 'object'` 时（不合 MCP 协议），它所在的那一页整个取不到：在第一页的按连不上处理，这台服务器的工具一个都不登记；在后面的页的照上面停下，已取到的照常登记。
- 某个 server 连不上（握手或列工具失败）时记一行 error 日志（`连接 MCP server「<id>」失败: …`），并经 `webuiServer` 发一条 `level: 'error'` 的提示：id 为 `connect:<server-id>`，标题「MCP 服务器「\<id>」连不上」，`detail` 先写怎么修（检查这台服务器的 `command`、`args` 与 `env`，改好后保存配置即重连），再接失败原因，跳转「去配置」。提示出现在 WebUI 的「需要处理」与本插件的详情里；它归属这次激活，改好配置后插件重载，旧提示随之撤回，新的激活连上了就不再发。连接只在激活时做一次，没有自动重连。WebUI 服务端不在时只记日志。
- 启动时的握手与列工具在停用或停机时中止，中止不记连接失败，也不发提示。每个 server 连接成功后，经 `lifecycle.use.onDispose` 注册 `client.close()`；插件关闭时断开所有已连接的 server，关闭时抛出的错误被忽略，仅记 debug 日志。
- 桥进来的工具声明可转后台（`background`，让出时限用执行器的默认 30 秒）：远端工具多久结束不可知，在前台等满让出时限还没结束，[plugin-tools](plugin-tools.md#转后台与后台任务) 的执行器把这次调用登记成后台任务、先回给模型，正常结束时通知发起它的会话。调用带上执行器给这次调用的中止信号，中止时 SDK 向服务端发 `notifications/cancelled`；请求超时取 `setTimeout` 能表示的最大值 2147483647 毫秒（SDK 默认的 60 秒会把长任务截断，传 `Infinity` 又会被 Node 当成 1 毫秒），等多久由执行器的让出时限管。远端工具的参数表里已有 `runInBackground` 或 `waitSeconds` 的（按 api-tools 的 `takenBackgroundParams` 判断），执行器不会让它让出，本插件就不声明可转后台、记一条警告，请求超时照 SDK 默认的 60 秒，工具照常登记。
- 远端工具的返回文本经 `wrapUntrustedContent` 套上不可信内容边界。返回 `isError` 时不套边界，结果为 `{ error: "MCP 工具返回错误：\n<正文>" }`；调用失败（含被中止）时结果为 `{ error: "MCP 调用 <server-id>/<工具名> 失败：<原因>" }`。请求发出后没等到应答的（被中止、到时、等的时候连接断了），远端可能已经做了，原因后面加「（可能已经执行，先查再决定要不要重发）」；没连上而没有发出的、远端回了错误的不加。两种都按工具报失败的约定放进 `error`，工具卡与后台任务据此记为失败。
- 返回里文本以外的内容块在文字里写成 `[<类型>]`。这次调用的主模型能看图（工具调用上下文的 `acceptsImages`）且返回不是 `isError` 时，带 `data`（base64）与 `mimeType` 的 `image` 块另转成 `data:<mimeType>;base64,<data>`，随结果的 `images` 交给主模型，文字里原位置照旧写 `[image]`；别的情形只写 `[image]`。格式与体积不在这里判：装了 plugin-media 时由它交给主模型之前的直通出口判，没装时不判。
- 插件另外注册 `mcp:_meta` 分组下的两个自服务工具：`mcp_list_servers`（0 级、不确认，只读列出有效 server 的 id / command / enabled / visibility）和 `mcp_set_server_enabled`（只有 owner、不确认，切换列表中已有条目的 `enabled` 并持久化，插件重载后生效）。后者改之前按写主配置文件交[触及](plugin-reach.md)的判定（主配置文件在只有写要批的路径里：全机档放行，其余档要问，关闭档拒），判定不许的回 `error`、配置不变；没有变化的不交判定；触及或宿主路径不在时它不可用。后者以插件在配置文档里的原配置为底，判定通过之后再读一遍，只改目标条目的 `enabled`（`env` 的引用原样交回，密钥不变）：几个会话同时开关几台时谁也不盖掉谁的改动。先改成的一台引起本插件重载，那时判定还没回来的几台，与模型在同一步里排在它后面叫的几台都没有改，回「工具 mcp_set_server_enabled 已撤回登记（所属插件停用或重载），未执行」，重载之后再调一次。等判定期间这一条已经被删掉的回没有这台服务器。改动经 `host-config` 的 `applyPluginConfig` 一步改运行态、写文档并落盘；`host-config` 缺席时返回 `error`，不改运行态；插件停机中或正在卸载、运行态不受理时返回 `error`，配置不变。改成了与本来就是这个值的都返回 `{ ok: true, message }`。宿主受理了重载就写文档、落盘并返回，不等重载做完，`message` 写明「插件正在重载、重载后生效」；运行态已是要改成的值（配置文档与运行态原本不一致）时不重载，写明不用重载。落盘失败（如配置文件有尚未生效的外部修改而拒写）时运行态照样切换，仍返回 `ok: true`，`message` 另注明落盘失败的原因：配置文件里仍是原值，重启或配置重新载入后可能回退（拒写时配置重新载入以文件为准；其它写入错误时改动仍留在配置文档里，之后别处保存成功会一并写进文件）。不提供新增 server 的工具；未配置任何有效 server 时只注册这两个。

## 安全注意事项

- 外部 server 是**不受信任的第三方进程**。服务器配置的档次 `visibility` 换算成桥进来的工具的门槛：默认 `owner` 只有 owner，
  `public` 0 级、`sensitive` 1 级、`restricted` 2 级。门槛不看工具自报的注解；注解里只用 `readOnlyHint`：标了只读的声明 `parallel`，
  同一步里的几次同时做（见 [api-tools](../api/api-tools.md#同一步里的先后)）。只有确认全部工具都只读的 server，
  才应显式放宽为 `public`。
- 桥进来的工具一律要确认：远端做什么插件看不见，每次调用要够门槛的人批；出不了审批卡的一轮（不是人亲手发起的）直接拒。
  owner 可在权限页逐个关掉确认，关掉后对所有会话生效，够门槛的人就能直接调用。
- 本应用的门槛照常生效：等级不够的调用按 [plugin-authority](./plugin-authority.md) 的规则出卡或拒，owner 不受等级限制。

## 依赖

- `@modelcontextprotocol/sdk` ^1.29.0
- `uses.tools`：required，描述符来自 `@aalis/api-tools`
- `uses.webui`：optional，描述符来自 `@aalis/api-webui`，用来发连不上的提示
- `uses.network`：required，描述符来自 `@aalis/api-network`：给 MCP 服务器子进程按本实例的出口写代理变量
- `uses.hostConfig`：optional，描述符来自 `@aalis/api-host-config`：`mcp_set_server_enabled` 经它改配置，不在时这个工具回失败
- `uses.paths`：optional，描述符来自 `@aalis/api-host-paths`：握手时自报的客户端名字是 `<应用名>-mcp-client`（宿主不提供时应用名是 `aalis`）；`mcp_set_server_enabled` 从它取主配置文件的路径，不在时这个工具用不了
- `uses.reach`：optional，描述符来自 `@aalis/api-reach`：`mcp_set_server_enabled` 靠它判能不能写主配置文件，不在时这个工具用不了，桥进来的工具不受影响

## 已知限制

- 仅支持 stdio transport，SSE / HTTP client 暂未实现。
- 单个 server 连接失败不会阻止插件或 Aalis 启动，也不影响其它 server：错误写进日志并发提示（见「行为」），该 server 的工具不会注册。已连上的 server 中途断开时不发提示，它的工具调用回失败原因；重载插件后重新连接。
