# plugin-workflow — DAG 工作流编排

**包名**: `@aalis/plugin-workflow`  
**契约**: `@aalis/api-workflow`  
**源码**: `packages/plugin-workflow/src/index.ts`（引擎 `engine.ts`）

## 概述

声明式 DAG 工作流：一个工作流 = 触发器 + 节点图（`nodes` + `deps` 边）。引擎按 `deps`
拓扑分层执行，同层并行；任一节点失败整个 run 标记 `failed`。节点可声明 `out` 把字符串结果
存入 `outputs` 命名空间，供下游节点用 `{{outputs.<out>}}` 插值。

定义存 `workspace:/workflows/*.yaml`（用户/AI 资产），运行实例存 `data:/workflow-runs.json`（同一文件里还记 `once` 触发器的 `firedAt` 与定义者记录，形状 `{ runs, onceFired, definers }`）。

新定义的 `id` 用作新定义文件的文件名（`<id>.yaml`），只能用字母（中文等各种文字都行，含泰文、天城文与 NFD 写法要用的组合符号）、数字、下划线与连字符，看不见的韩文填充字母（U+115F、U+1160、U+3164、U+FFA0）不收：带 `/`、`..` 的会把写引到定义目录之外。不合规的报错、不保存（`workflow_define` 回 `error`，工作流页「新建或覆盖」与编排服务的 `defineWorkflow` 报错）。要写的 `<id>.yaml` 已经存在、存的是另一个 id 的定义时同样报错、不保存，写明被哪一条占用：另一条定义的文件名恰好是它，或者文件系统不分大小写与字形（如 macOS 默认的 APFS），`daily` 与 `Daily`、`K` 与开尔文符号（U+212A）落到同一个文件；存的就是这个 id 的（如载入不了的旧定义）照常覆盖。`defsDir` 里的定义按文件载入，文件名可以与 `id` 不同，`.yml` 也认；`id` 为空或带 `/`、`\`、NUL 的不载入、记一条警告，别的照常载入，不按新定义的字符集拒（如带空格、点的）。改写（同 id 覆盖、工作流页「启用」「停用」）与删除（`workflow_remove`、工作流页「删除」、编排服务的 `removeWorkflow`）对的都是这条定义载入或保存时的文件，不按 `id` 拼路径；删除只对已载入的定义动文件，只在内存里的定义不碰存储，别的 id 回不存在、不碰存储。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-workflow',
  displayName: '工作流',
  subsystem: 'workflow',
  uses: {
    cronEngine,
    storage,
    tools: optional(tools),
    webui: optional(webuiServer),
    authority: optional(authority),
    events,
    hooks,
    gateway: optional(gateway),
    agent: optional(agent),
    lifecycle,
    logger,
    config,
    provide,
  },
  apply(caps) { /* 见源码 */ },
});
```

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `defsDir` | string | `'workspace:/workflows'` | 工作流定义目录：从这个目录（storage URI）加载 *.yaml 定义；模型经 workflow_define 新建的定义也写到这里。 |
| `runsFile` | string | `'data:/workflow-runs.json'` | 运行历史文件：保存最近 N 条运行实例（storage URI）。读回时读不懂的单条运行（如 `null`、缺字段、开始时刻不是数）略过并记一条告警，别的照常，下一次写入时不再带上它们。 |
| `maxRuns` | number | `200` | 保留最近运行条数：超过则裁剪最旧的已结束的运行，在跑的不裁；最小 10。 |
| `enableTools` | boolean | `true` | 注册 AI 工具：开启后向模型提供 workflow_define、workflow_run 等工具。 |

## 触发器

| 类型 | 字段 | 说明 |
|---|---|---|
| `cron` | `expr` | 按 cron 表达式周期触发，经 `cron-engine` 服务订阅 |
| `interval` | `seconds` | 每隔 `seconds` 秒触发（向下取整，最小 1），经 `cron-engine` 以 `@every <N>s` 订阅；`seconds` 要是大于 0、不超过 2147483（约 24.8 天）的数 |
| `once` | `runAt` | 在指定时间触发一次，**一生只触发一次**：触发即把 `firedAt` 记入运行历史文件（`runsFile`），此后重启进程、重新注册、重复 `workflow_define` 都不再触发；**定义不存在时记录随之清除**——`workflow_remove` 清掉记录（有文件的定义删不掉文件时报错，定义与记录都保留；只在内存里的定义照常删除），手动删掉 `defsDir` 里的 yaml 也会在下次启动扫描定义后补清，同 id 重建都算新工作流。手动运行（工作流页「立即运行」、`workflow_run`、编排服务的 `runWorkflow`）还没触发过的 once 算它触发过，同样记下 `firedAt`，到点不再触发。`runAt` 须能被 `Date.parse` 解析；时间已过且从未触发过的补触发一次；补触发时用到的服务（如 agent、网关、工具）还没起来的，这次运行失败、照样记成触发过，不再补。运行历史文件读不出（不存在以外的读取错误、解析失败、结构不对）时无从判断是否触发过，本次运行不安排任何 once（含 `runAt` 在未来的），也不再写入该文件，`workflow_define` 定义 once 时回执带 `note` 说明本次运行不会触发，工作流页「新建或覆盖」保存 once、「启用」启用 once 时同样显示这句说明；修复文件后重启，或用 `workflow_run` 手动执行 |
| `event` | `event`, `filter?` | 订阅指定事件；`filter` 的每个键须与事件第一个参数的同名顶层字段严格相等；事件参数数组以运行变量 `args` 注入 |
| `manual` | — | 不注册触发器，仅手动运行 |

启用的定义 `cron`、`interval`、`once` 写错的，定义时直接报错、不保存，错误写明原因：`cron` 的表达式交 `cron-engine` 校验；`interval` 的 `seconds` 不是大于 0、不超过 2147483 的数（间隔交给定时器，超过 2^31-1 毫秒会溢出成每毫秒触发一次）；`once` 的 `runAt` 解析不了。`workflow_define` 回 `error`，工作流页「新建或覆盖」「启用」与编排服务的 `defineWorkflow` 报错。停用的定义（`enabled: false`）不注册触发器，不校验它，启用时再校验。已在 `defsDir` 里的定义照常载入，文件不改；启用着的、触发器写错的（与定义时拒收同一条规则，含下文订阅不可作触发源的事件的）不注册触发器、不会触发，记一条警告，写明是哪个定义、原因，要改掉触发器重新保存或删掉。

`event` 触发器不接受负载带会话内容（会话 id、平台、正文等）的事件：消息与回复（`inbound:message`、`inbound:message:archived`、`assistant:message:archived`、`message-archive:written`、`outbound:message`、`outbound:delivered`、`outbound:stream`），工具调用的参数、结果与输出（`tool:execute`、`tool:output`、`background:changed`），审批（`approval:created`、`approval:settled`），附件的识别结果（`media:processed`），待办（`todo:updated`），会话档案（`session:created`、`session:updated`、`session:completed`），会话的活动（`token:usage`、`token:request`、`agent:queue`、`checkpoint:changed`、`llm:usage`、`gateway:phase:done`、`memory:messages-deleted`、`memory:messages-rewritten`、`history:changed`、`session:step`、`session:deleted`），以及 `trigger:fired` 与编排自己的运行事件（`workflow:run:start`、`workflow:run:done`、`workflow:run:error`、`workflow:node:done`）。编排按定义者的身份运行（见下文「定义者与运行身份」），事件参数插值进 `tool` 节点的参数、`agent` 节点的指令或 `send-message` 节点的正文时，内容里不可信的部分就以定义者的身份下达，转发到别的会话还会造成跨会话泄露；单是会话 id 也让订阅者看出别人的私聊在活动。

定义订阅这些事件的编排时直接报错、不保存，错误写明是哪个事件：`workflow_define` 回 `error`，工作流页「新建或覆盖」与编排服务的 `defineWorkflow` 报错。已在 `defsDir` 里的这类定义按上文同一条规则：照常载入，触发器不注册，文件不改，启用着的记一条警告。这里只列第一方声明的事件。第三方插件声明的事件照常可以订阅，负载带会话内容的也一样，声明它的插件拦不住，由定义编排的人按插件的说明自己判断。

工作流页上，触发器写错的定义（不注册、不会触发）状态写「触发源不可用」与原因（定义时报的那一句），停用了的也一样；行上没有「启用」「停用」，要改掉触发器经「新建或覆盖」重新保存，或删掉它。写错按定义时拒收的同一条规则判：`cron` 的表达式无效，`interval` 的 `seconds` 不是大于 0、不超过 2147483 的数，`once` 的 `runAt` 解析不了，`event` 订阅上面这些不可作触发源的事件。

由 plugin-scheduler 的定时任务触发编排，两条路的现状：

- `trigger:fired`：plugin-scheduler 每次执行任务时广播，但不带 `workflowId`，本插件只运行带 `workflowId` 的（见下文「事件」）；`event` 触发器订阅 `trigger:fired` 又在上面的拒绝之列。
- `scheduler:job:start`、`scheduler:job:done`：`event` 触发器可以订阅，事件参数是任务名，`{{vars.args[0]}}` 取任务名。第一个参数是字符串，`filter` 按对象的顶层字段比对，写了非空的 `filter` 就永远不触发；不写则每个定时任务执行都触发一次，选不出某一个任务。

所以无法让某一个定时任务触发编排。要按时间运行编排，用编排自己的 `cron`、`interval` 或 `once` 触发器；要在某个会话里做事，用 `send-message` 或 `agent` 节点指向那个会话。

## 节点类型

| 类型 | 关键字段 | 说明 |
|---|---|---|
| `tool` | `tool`, `args` | 调用一个已注册工具；`args` 支持插值 |
| `send-message` | `sessionId`, `content`, `platform?` | 向会话投递 `inbound:message`（fire-and-forget，不等回复）；`platform` 默认 `internal`。正文写成指令的也不执行，当普通消息交给她。消息只有网关收、只为交给 agent，网关或 agent 不在时节点失败、不发 |
| `wait` | `seconds` | 等待固定秒数，不超过 2147483（约 24.8 天；等待交给定时器，超过 2^31-1 毫秒会溢出成立刻结束）：超过的定义时报错、不保存，`defsDir` 里的不载入 |
| `agent` | `instruction`, `sessionId?`, `platform?`, `timeoutSeconds?` | 把指令派发给 agent **并等待本轮回复**；回复文本作节点结果；`platform` 默认 `workflow`。`instruction` 写成指令系统的指令也不执行，交给 agent |

`args`（递归处理其中的字符串）、`content`、`instruction`、`sessionId`、`platform` 支持 `{{vars.X}}`（运行变量）与 `{{outputs.Y}}`（上游节点输出）插值；`tool`（工具名）、`id`、`out`、`deps` 不插值。

## `agent` 节点：确定性的多智能体编排

`agent` 节点是 `send-message` 的「等回复」版：经网关把指令送进目标会话（来源 `workflow:<编排>:<节点>`），在目标会话里
单独成一轮、排在那里在跑的一轮之后；送达在节点自己的异步上下文里调用，节点只认它开的那一轮的 `agent:turn:after`（同一会话里
别的回合、同一编排别的运行的同名节点都不认），把回复经 `out` 存入
`outputs`。配合 `deps` + 插值，单个 DAG 即可表达「分解 → 依赖 → 串/并行 → 管道 → 聚合」的确定性编排流程。

- 省略 `sessionId` 时为该节点生成一次性隔离子会话 `workflow::<runId>::<nodeId>`，适合子任务场景。这个 id 只用 `::` 分段、
  不含单冒号，不会被当成 IM 房间，按节点的 `platform` 选平台档；显式指向 IM 房间（`<平台>:...`）时按房间的出生平台选档，
  节点的 `platform` 不影响选档。
- `timeoutSeconds`（默认 120，不超过 2147483 即约 24.8 天，与 `wait` 的 `seconds` 同一条）内未收到回复 → 节点失败；`outcome=error/aborted` → 节点失败；
  `outcome=silent`（agent 选择不回复）是合法结果，节点成功、输出空串。
- 立即失败、不等满超时：网关不在；指向发起这次运行的会话（经 `workflow_run` 调用时，那一轮在等这次运行，节点无法开始一轮）；
  指令在网关相位被吞（禁言、限速等）或排着时被放掉，没开轮；agent 不在（启动时还没起来、跟着必需的服务重启），网关往目标会话里
  回一句「Agent 服务不可用」，没开轮。

示例：两路 agent 并行调研 → 第三个 agent 聚合（管道传值）：

```yaml
id: research-and-summarize
trigger: { type: manual }
vars:
  topic: "向量数据库选型"
nodes:
  - id: scout_a
    type: agent
    instruction: "从性能角度调研：{{vars.topic}}"
    out: a
  - id: scout_b
    type: agent
    instruction: "从成本角度调研：{{vars.topic}}"
    out: b
  - id: summarize
    type: agent
    deps: [scout_a, scout_b]
    instruction: "综合下面两份调研给出结论：\n性能：{{outputs.a}}\n成本：{{outputs.b}}"
    out: report
```

## 定义者与运行身份

每个编排记下定义者，是一份名单：经 `workflow_define` 定义的取调用那一轮的人（工具调用上下文的 `people`；它只有 owner、要 owner 确认，别人或几个人的一轮经 owner 批过才定义得了，见下文「注册工具」），经工作流页「新建或覆盖」保存的取登录的 owner；覆盖即换成覆盖者，启用与停用沿用原来的。定义者不写进定义文件，也不从定义文件读：它按 `平台:账号` 列表连同写进文件的那份文本的哈希记在 `runsFile` 里，载入时文本对得上、名单每项都拆得开才带上定义者。下面几种没有定义者：

- 经编排服务的 `defineWorkflow` 定义或覆盖的（别的插件调用的）：服务认不出调用方是谁；
- 手写进 `defsDir`、没经工作流页或 `workflow_define` 存过的定义；
- 定义文件在磁盘上被改过的；
- `runsFile` 读不出时载入的全部定义。

要让这类编排按 owner 执行，在工作流页用「新建或覆盖」存一次。只在内存里注册的定义（不写入磁盘），定义者也只在内存，重启后随定义一起没有。

工作流内部的 `tool` 节点与 `send-message`、`agent` 节点投递的消息按运行身份过权限闸，运行身份是一份名单，权限服务每次判时按名单里各人此刻的等级与权限组裁决。运行身份取定义者与调用者里不全是 owner 的一方：调用者的名单都是 owner 的账号时取定义者（没有即匿名），否则取调用者。两者都是 owner 才按 owner 执行；owner 调用别人定义或覆盖过的编排时，按那个人的等级执行。调用者按入口定：

| 入口 | 调用者 |
|---|---|
| `workflow_run` | 调用那一轮的人（工具调用上下文的 `people`）：它只有 owner、要 owner 确认，owner 的一轮是她，别人或几个人的一轮经 owner 批过后按这份名单跑 |
| 编排服务的 `runWorkflow` | 调用方传的 `caller`（不传即匿名）：别的插件经它调用时，调用者不是 owner 的按调用者执行 |
| 工作流页「立即运行」 | 登录的 owner |
| `cron`、`interval`、`once`、`event` 触发与 `trigger:fired` | 定义者 |

`event` 触发的事件参数（运行变量 `args`）与 `trigger:fired` 的 `payload` 作为运行变量进入这次按定义者身份的运行：插值进 `tool` 节点的参数、`agent` 节点的指令或 `send-message` 节点的正文时，触发方写的内容就以定义者的身份下达，订阅的事件与 `trigger:fired` 的发出方要可信。

判 owner 用权限服务（`authority`，optional）。它不在时（停用或重载的窗口）判不出谁是 owner：调用者与定义者的名单逐项相同时按这份名单执行，否则按匿名。

## 注册工具

| 工具 | 说明 |
|---|---|
| `workflow_define` | 定义/覆盖工作流（完整 YAML）；要 owner 确认，审批卡上是 YAML 原文（见下文） |
| `workflow_run` | 手动触发一次运行，等它执行完毕回结果；所在的一轮被停下（停止键、`/stop`、禁言、`/clear`）时只是不再等，回 `error`「调用已中止，不再等」，运行照常进行，要停这次运行，到工作流页「最近运行」里取消；本插件停用、重启时同样回这句，运行随拆卸取消 |
| `workflow_list` | 列出全部定义 |
| `workflow_get_runs` | 查询最近运行历史 |
| `workflow_remove` | 删除定义（含磁盘文件） |

以上工具均属 `workflow` 工具组。`workflow_define`、`workflow_run`、`workflow_remove` 只有 owner、要确认：编排存下来以后按定义者的身份自己运行，节点能往任意会话发消息、开一轮，与子任务、定时任务、停后台任务同一规则。`workflow_list` 与 `workflow_get_runs` 只看不改，2 级、不确认（运行的出错原因带会话 id，私聊会话的 id 带对方账号，与 plugin-scheduler 的 `scheduler_list_jobs` 同一档）。

`workflow_define` 与 `workflow_remove` 另在写、删之前按编排定义的 id 交[触及](plugin-reach.md)的判定：编排定义不在围栏里，全权档与工作区档放行，只读档与隔离档按范围外写判（越界要问时出卡），关闭档拒。判定不许的不定义、不删，回 `error`。触及不在时这两个工具不可用。

确认怎么判：人亲手发起的一轮出审批卡请 owner 批（这三项要 owner 确认，不论这一轮是谁），批过的调用照这一轮的人执行（owner 的一轮定义者、调用者是她），`workflow_define` 的审批卡上是 YAML 原文。owner 在 `authorityOverrides` 里关掉这一项的确认时，她的一轮不再问，定义因此不经审批，原文没经 owner 过目；别人的一轮门槛不够，照样出卡请 owner 批。出不了卡的回合（定时任务、编排节点、mcp-server、空闲触发与主动发言等）里，要确认或门槛不够的一律被拒。批了 `workflow_run` 只是让这次运行启动，运行里的步骤照上文按运行身份过权限闸，要确认的照样被拒（owner 关掉了确认的除外），不因为批了启动就放行。工作流页的「新建或覆盖」「立即运行」「删除」是 owner 亲手操作，不走审批。

## 工作流页

WebUI 插件详情里的「工作流」页（`key: 'workflows'`）：

- 概况：定义数、启用数、24 小时内的运行与失败次数（失败不含已取消的）；
- 定义表：ID、名称、触发、节点数、状态（启用、停用，或触发器写错的写「触发源不可用」与原因，见上文「触发器」）、定义者（没有定义者的写「匿名」）、描述。选中一个，详情里显示它的 YAML。行动作「立即运行」（运行没有成功时回错误与原因）、「启用」「停用」（按当前状态显示其一，改写磁盘上的定义；触发源不可用的两个都没有）、「删除」（确认框，连同磁盘上的定义文件；不存在时回错误）；
- 最近运行表：工作流、状态、触发来源、开始时间、用时、错误与运行 ID，列最近 50 次，更早而还在跑的接在后面。在跑的运行有行动作「取消运行」（确认框；调编排服务的 `cancelRun`，各节点怎么停见 [workflow 服务](../services/workflow.md#_7-边界与注意事项)「取消打断阻塞中的节点」）：记录留在运行历史里、状态为「已取消」；已结束的运行没有这个按钮，页面没刷新、运行已经结束时点了回「这次运行已经结束」。进程没有正常退出（崩溃、被强行结束）时还在跑的运行，下次载入运行历史时是「已取消」，错误写「进程退出时中断」，用时写「—」；
- 「新建或覆盖」：带输入的动作，粘贴完整 YAML，可选不写入磁盘。

运行与节点的错误原因按读者的语言显示（类型见 [workflow 服务](../services/workflow.md)）。定义增删、每次运行开始与结束，页面都重取。

## 事件

| 事件 | 说明 |
|---|---|
| `trigger:fired` | 订阅外部触发事件：仅当事件带 `workflowId` 时运行对应 workflow，`payload` 并入运行变量；plugin-scheduler 广播的该事件不含 `workflowId`，不会触发工作流 |
| `workflow:run:start` / `:done` / `:error` | 运行生命周期 |
| `workflow:node:done` | 单节点完成（含 `NodeRunInfo`） |

## 相关

- 定时任务（与本插件共用 `cron-engine` 服务）：[plugin-scheduler](./plugin-scheduler.md)
- 子会话分发（agent 自主编排版）：[plugin-subagent](./plugin-subagent.md)
