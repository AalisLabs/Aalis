# api-tools — 工具系统契约

**包名**：`@aalis/api-tools`  
**源码**：`packages/api-tools/src/index.ts`  
**实现**：`@aalis/plugin-tools`（`tools` 服务本体）；`@aalis/plugin-tool-system` 等 `plugin-tool-*` 是往里注册工具组的生产方

## 概述

定义 AI 工具系统的全部「非实现」契约：

- 工具数据结构（`RegisteredTool` / `ToolGroupInfo` / `ToolSummary`），可转后台的执行器参数名判据 `takenBackgroundParams`
- 工具调用上下文（`ToolCallContext`，调用方交的是 `ToolCallRequest`）—— 平台/会话语义与这一轮的人
- 工具执行通知（`ToolExecuteMessage`）与执行中的流式输出（`ToolOutputMessage`）
- 工具结果的结局：`integerIn`、`exitCodeOf`、`toolFailed`；不可信内容的包法 `wrapUntrustedContent`
- 服务接口 `ToolService`、描述符 `tools`、绑定接口 `BoundTools`、`withToolGroups`
- 后台任务登记：`BackgroundTask`、`BackgroundTaskService`、描述符 `backgroundTasks`；结束通知的种类 `BACKGROUND_TASK_NOTICE` 与事实 `BackgroundTaskNoticeFacts`
- 申请参数名 `APPROVAL_PARAM`（`'_approval'`，见下文「申请参数」）
- 向 `EventMap` 注入 `'tool:execute'`、`'tool:output'` 与 `'background:changed'`

**注**：取不可信网址时的目标判定在网络服务（`@aalis/api-network` 的 `fetchUntrusted`）；工具输入路径解析在 `@aalis/api-storage`。本包的函数只有契约里约定的判据与写法：工具结果的结局、执行器参数名、不可信内容的包法。

## 服务接口

```ts
interface ToolService {
  register(tool: Omit<RegisteredTool, 'pluginName'>, contextId: string, seat: string): () => void | Promise<void>;
  getDefinitions(filter?: { selection?: ToolSelection; sessionId?: string }): ToolDefinition[];
  getSummaries(filter?: { selection?: ToolSelection; sessionId?: string }): ToolSummary[];
  // 每条登记（含露出 alias 的），按工具表的次序；policy 已按 UNDECLARED_POLICY 补上，不含 owner 的覆盖
  getAll(): Array<{ name; alias; exposed; place?; description; pluginName; policy; groups; display?; lookup?; touches?; background? }>;
  aliasesOf(name: string): string[];           // 这个名字登记着的各条的 alias，次序同 getAll；只查这个名字的，不扫全部登记（后台任务工具的名字除外）
  execute(toolName: string, args: Record<string, unknown>, callCtx: ToolCallRequest): Promise<ToolExecutionResult>;
  keepResult(callCtx: ToolCallRequest, result: string): Promise<string | undefined>;
  selectionOf(sessionId: string, platform?: string): ToolSelection;
  setExecutionGuard(guard: ExecutionGuard | undefined): void;
  registerGroup(group: Omit<ToolGroupInfo, 'pluginName'>, contextId: string, seat: string): () => void;
  getGroups(): ToolGroupInfo[];
}
```

插件侧不要直接调 `ToolService.register(..., contextId, seat)`。`contextId` 由绑定门面填本次激活 id，`seat` 填登记方的位次（宿主的根是空串，插件是它的实例 id）。`register` 返回撤回（幂等，只撤这一条）：当场摘掉这一条、断开它在跑的调用收到的信号，交回的 Promise 在交给了处理函数的调用都落定时落定。

<a id="同名场所与让位"></a>
### 同名、场所与让位

工具表的次序先比场所（处处可见的在前），再比让位（没声明 `yields` 的在前），再比位次的码元序，同一位次按登记先后。同名的几条都留着，每条登记露出一个名字：

- 处处可见的登记在全部处处可见的登记里算，限场所的（`place`）在处处可见的加同一场所的登记里算；同名第一条露出原名，其余露出 alias。
- alias 是只指这一条的写法：`名字_hash`，由 api-authority 的 `hashedName(name, source)` 算，source 是登记方的实例 id，限场所的另接 `\0` 与场所键。重启、重新登记后不变；alias 永远指那一条，用着原名的那条也能按 alias 调用与配置。
- 露出的名字与会话开了哪些分组无关；排前的那条撤回后，下一条在下一次取清单时回原名。
- `getDefinitions`、`getSummaries` 给了 `sessionId` 列处处可见的与这个会话的场所的（子会话取根会话的场所），不给只列处处可见的；给了 `selection` 只列选上的（见下文「会话选的工具」），不给只列默认开的分组（`byDefault`）里的；名字写露出的。`execute` 在调用所在会话看得见的登记里按露出的名字或 alias 找。`getAll` 列每条登记，带 `alias`、`exposed` 与 `place`。
- 两条同名登记的 alias 相同（两个 source 的 hash 撞上）时，按这个写法只找得到其中一条：执行先按露出的名字找，再按 alias 找，两条都以 alias 露出时找到排在前面的那条。执行器告警点名两方。

`keepResult` 留下一次调用的结果全文，调用方只给得出开头一段时调（第一方 agent 截短过长的结果时）。交回写给模型的一句「全文怎么取」；没留下时（不在对话回合里、会话单独关掉了 `background_output`、记忆服务不在或写不进去）交回 `undefined`，不抛。

`setExecutionGuard` 注入执行守卫；传 `undefined` 摘掉，需要更高等级或确认的工具退回 fail-closed。plugin-authority 激活时注入、停用时摘掉。经审批放行的调用，交给处理函数的与转后台登记的都是调用方交来的上下文，它派生的（结束通知、子代理、定时任务的创建者）带这一轮的人，不换成批的人。

## RegisteredTool 结构

```ts
interface RegisteredTool {
  definition: ToolDefinition;             // OpenAI 风格函数声明
  handler: (args, callCtx: ToolCallContext) => Promise<string | ToolExecutionResult>; // { content, images? }：images 交主模型亲眼看
  pluginName: string;
  policy?: OperationPolicy;               // 权限声明：门槛与要不要确认；没写的按 UNDECLARED_POLICY（只有 owner、要确认）
  groups?: string[];                      // 工具分组；没写的归进 `other`（其他），声明了 lookup 的除外
  display?: ToolDisplay;                  // 工具卡与审批卡上的展示种类
  background?: { yieldSeconds?: number }; // 可以转后台，见下文
  touches?: readonly [string, ...string[]]; // 碰哪些范围（「对象:动作」）：守卫在处理函数调 approveFor 时判，见下文
  parallel?: true | ((args) => boolean);  // 可以与同一步里别的声明了它的同时做，见下文「同一步里的先后」
  sandboxed?: true;                       // 起命令的工具：调用可以申请出沙箱，见下文「申请参数」
  direct?: true;                          // 总是直接给模型，见下文
  lookup?: true;                          // 只为找工具、本身不做事，见下文
  place?: string;                         // 只在场所键是它的会话里可见，见上文「同名、场所与让位」
  yields?: true;                          // 与没声明它的同名登记让位，见上文
  folder?: { dir: string; remove(): Promise<void>; promote?(): Promise<void> }; // 登记来自本机的一个文件夹，见下文
}
```

处理函数收到的 `args` 合得上参数表，不用自己再核类型。执行器在过守卫与出审批卡之前对着 `definition.function.parameters` 核一遍，合不上的当场拒绝，错误文字说清是哪一处（如 `参数「edits[0].oldText」要是 string`），模型照着改：

- 核的是各层的 `type`（可以写几个）、`enum`、`items`、`properties` 与 `required`，以及最外层的 `additionalProperties: false`。别的关键字不核（如 `minimum`、`maxLength`、`pattern`、`anyOf`），由处理函数自己管。
- 不代为转换：要数字的给 `"5"`，拒绝。`integer` 收 `5.0`，不收 `5.5`；`number` 收整数。
- 可选的参数写成 `null` 也拒绝，除非 `type` 或 `enum` 里有 `null`；不认 `nullable`。值是 `undefined` 的当没写。
- 写法认不出的不核：不认识的类型词、按位次写的 `items`、有对象的 `enum`。
- 经 MCP 接来的工具同样核，参数表是远端给的那份。

`folder`：登记来自本机的一个文件夹（工具的定义与脚本在里面）时由登记方给出。`dir` 是文件夹的真实路径，工具注册表的工具页上写出它；`remove` 删掉整个文件夹，限场所的另可给 `promote`，把它挪成处处可见的。这两样由 owner 在工具页上点，不经触及判定；做完时登记已按新的样子换好（删掉的撤回，挪走的换成处处可见的一条），做不成时抛错，原因显示给 owner。`getAll()` 不交出它。挪成处处可见的之后 alias 随之变了（alias 由登记方与场所算出），各层按旧 alias 写的开关不再指它。

`OperationPolicy` 与 `UNDECLARED_POLICY` 从 `@aalis/api-authority` 导入，各项的含义见 [api-authority 的「权限声明」](./api-authority.md#权限声明)。参数表里不能有 `_approval`：执行器把它留作申请参数（见下文）。

`touches` 声明这个工具碰哪些范围，按「对象:动作」写，与贡献点 `authority:scope` 登记的范围说明的 id 对应（第一方有 `local:read`、`local:write`、`local:exec`、`local:network`、`session:read`、`session:operate`、`job:operate` 与 `work:operate`，见 [api-authority](./api-authority.md)），不为空。权限页照它列出这个工具碰的范围（按登记的称呼写，没登记的写原样）；`getAll` 的结果带着这一项。碰别的会话或本机的工具声明它：要不要人批看碰的是什么，处理函数里才知道。执行器不在调处理函数之前过守卫，处理函数在做之前调一次 `approveFor`，守卫这时判（见下文 [ToolCallContext](#toolcallcontext)）。

`direct` 声明这个工具总是直接给模型：工具多、只把一部分直接给模型的一层（参考实现是 [plugin-tool-search](../plugins/plugin-tool-search.md)）也带着完整定义直接给它；分组没开的照旧不给。提示词里叫模型直接调的工具声明它。`getSummaries` 的结果 `ToolSummary` 带着这一项。

`lookup` 声明这个工具只为找到要用的工具、本身不做事（如按关键词搜工具）。`getAll` 的结果带着这一项；会话服务据此给工具卡标 `lookup`（会话协议 tool-call 条目），界面不单独显示这类调用，失败的与等审批的照常显示。

### 可转后台

`background` 声明这个工具可以转到后台：它响应中止信号（`ToolCallContext.signal`），晚些拿到结果仍有意义。执行器（[plugin-tools](../plugins/plugin-tools.md)）对声明了的工具统一处理：

- 发给模型的参数表多两项：`runInBackground`（布尔，立即转后台）与 `waitSeconds`（前台最多等多少秒）。执行时这两项先取出，再做参数校验、过守卫、交给工具；审批事实与工具拿到的参数里都没有它们。参数表里已有同名项的工具当作没声明，执行器记一条警告，工具照常登记。`takenBackgroundParams(parameters)` 回参数表里已有的这两项的名字，执行器按它判断；桥接远端工具的插件据此不声明，等多久照远端调用自己的超时。
- 过了守卫之后先在前台等让出时限：`waitSeconds`，缺省取 `yieldSeconds`，再缺省是 30 秒；上限取执行器的配置。在前台时回合被停下（停止键、禁言、停机等）一并中止它。声明了 `touches` 的，处理函数交判定、守卫回来之前不转后台（带 `runInBackground` 的也一样），让出时限从判定过了算起；没交判定就结束的与判定没过的，在前台回处理函数的结果。
- 到时没结束、或带了 `runInBackground`，对话回合里的调用登记成后台任务（见下文「后台任务登记」），先回给模型任务 id、已有输出的末尾与一句「已转到后台，结束时会通知你；不必等它，可以先回复」；此后回合怎样都不动它，结束时通知发起它的会话。不在对话回合里的调用（不在入站回合里，或没有 `turnId`、`callId`，如工作流的工具节点、mcp-server）没有可以通知的对话：带 `runInBackground` 直接回错，到让出时限还没结束就中止并回报已有输出。
- 同一会话里对话回合中在跑的可转后台调用有上限（前台与后台一起数），满了时新的调用在过守卫之前就被拒绝。不在对话回合里的调用不会转后台，不占名额。
- 在前台等着的对话回合里的调用可以由人手动转到后台（后台任务登记的 `moveToBackground`，见下文），不等满让出时限，结果与到时转后台相同；守卫还没回来的同带 `runInBackground` 的，判定过了才转。`getAll` 的结果对执行器当作可转后台的登记（声明了 `background`、参数表里没有那两项）带 `background: true`，会话服务据此给在前台跑的工具卡标出可以转后台。

没声明的工具照旧等到底，照它们自己的超时。`background` 不进 `ToolDefinition`（那是交给模型服务的工具声明，服务商适配照它发出，函数名不合服务商的格式时改写）。

<a id="same-step-order"></a>

### 同一步里的先后

模型在同一步里叫的几次可以同时交给 `execute`。同一回合（`turnId` 相同）里的几次按交来的先后做，效果与一步一次叫一样：

- 没声明 `parallel` 的，等先交来的全部返回了才开始。
- 声明了 `parallel` 的，等先交来的里没声明的都返回了就开始，彼此不等。

「开始」管这次调用的全部：按名字找登记、核参数、占后台名额、过守卫、交给处理函数。所以先新建用户工具再叫它的找得到，先换目录再写文件的写在新目录里，先删掉再按同名新建的不撞名；要批的几次，前一次批过、做完了，才出下一次的卡。处理函数不用管同一步里的先后，据状态报错的检查照常放在交判定之前。

`parallel` 给只读的，与几次之间互不相干的（各画各的图、各看各的图）声明。改东西的、往外发的、起命令的、等别的事做完的（后面几次要看的正是等到之后的样子）、会改动「哪个最近用过」这类记录的，与拿不准的都不声明：漏声明只是慢一点，多声明会做乱。能不能同时做要看参数的给函数，如 `http_request` 只有 GET、HEAD 与 OPTIONS 算。函数在调用交来时问，拿到的是模型写的原样参数：还没对着参数表核过，也带着执行器的参数（`_approval`、`runInBackground` 与 `waitSeconds`）；缺了、类型不对的都要受得住，拿不准回 `false`，不能抛错。

执行器这样做：

- 先交来的没批、出错了同样算返回，后面的照做（`cd` 没换成的，按原来的目录）。转到后台的，到转的那一刻算返回；等着的时间不算进让出时限，要求立即转后台的轮到了才转，还没轮到的不能手动转。
- 有没有声明 `parallel` 按交来那一刻的登记算；那时还找不到的名字（前面的可能正要建它）按没声明的排。轮到时登记已换成新的，用新的；撤下了、没有新的的，回「工具 X 已撤回登记（所属插件停用或重载），未执行」。改完就重载自己所属插件的工具（如开关 MCP 服务器的那个）在一步里叫两次，第二次回的就是这句，下一步再叫就成。
- 等着时这一轮停下的回「回合已中止，未执行」，执行器停用的回「工具注册表正在停用，未执行」，都当场回，不等前面的。
- 「返回了」只到工具返回为止：写下文件、由别的插件监听到了再重读的（如子代理的类型文件），轮到后一次时可能还没重读完，用的是旧的，下一步再叫。
- 没有 `turnId` 的（工作流的工具节点、mcp-server）不排。
- 轮到一次调用、开始做时，执行器调一次它的上下文里的 `onStart`，等它返回再往下做。不用等的，在 `execute` 被调的同一拍里就调到；没轮到就收掉的不调。它只管交来的这一次，处理函数收到的上下文里没有它。
- 处理函数里再调 `execute` 的，把收到的上下文带上，`callId` 照原样：处理函数还没跑完的里有这个 `callId` 的，就是它自己，不排，转到后台之后再调的也一样。换掉 `callId` 又带着 `turnId` 的，会等自己返回，一直等到这一轮停下。

### 申请参数

按此刻的生效声明可能要人批的工具（门槛高于默认等级，或要确认；生效声明是插件的声明叠上 owner 的覆盖，按权限服务的 `policies` 查，权限服务不在时就是插件的声明，没写声明的按 `UNDECLARED_POLICY`）与声明了 `touches` 的工具（这次碰的有在范围外的就要人批），执行器在发给模型的参数表里补一项 `_approval`，每次取声明（`getDefinitions`）时按此刻的生效声明现算：owner 调高了门槛或改成要确认的工具随之带上，严格模式（`strict`）下服务商按参数表约束输出，模型照样写得出它；撤掉覆盖之后又不带。`{ "reason": "<为什么要这样做>" }`，`reason` 必填、不许别的项。执行时任何工具调用里的这一项都先取出（owner 调高了门槛的工具，模型照拒绝回的写法写也收得到），写法不对时回正确写法、不执行；原因去掉首尾空白交给执行守卫（api-authority 的 `ExecutionGuardContext.reason`），空的算没写，不交给处理函数，也不进审批卡的参数。工具自己的参数表里有 `_approval` 的登记不生效：执行器记一条告警，并在「需要处理」里列出，撤回这个登记时撤掉。

声明了 `sandboxed` 的工具（起命令的，命令按会话的档位进沙箱）不论门槛都补这一项，另多一个可选的 `request`：命令出沙箱的申请，只管这一条命令、要 owner 批。

```ts
type SandboxEscape = {
  host?: true;                // 在本机执行
  read?: readonly string[];   // 要读的路径：绝对路径，或相对当前目录的路径
  write?: readonly string[];  // 要写的路径，写法同上
  network?: true;             // 联网
};
```

至少写一项；`host`、`network` 只能是 `true`，`read`、`write` 是不空的路径列表。写法对的经 `ToolCallContext.escape` 交给处理函数，处理函数连同命令一起交判定（见 [sandbox 服务](../services/sandbox.md) 的 `prepareCommand`）；没写原因、出不了卡时，守卫回的写法照这次写的参数填（`ExecutionGuardContext.given`），带上这份申请。没声明的工具写了 `request` 回正确写法、不执行。

### 展示种类

```ts
type ToolDisplay =
  | { kind: 'command'; fields: { command: string; cwd?: string }; result?: { exitCode: string } }
  | { kind: 'command'; command: string; result?: { exitCode: string } } // 命令写在定义里
  | { kind: 'file-change'; fields: { path: string; removed?: string; added?: string }; result?: { line: string } };
```

`fields` 写明各项取自哪个参数（参数名）：`command` 是命令与工作目录；命令不经参数交来、写在工具定义里的（按定义跑一条固定命令，参数另经环境变量等途径交给它），不写 `fields`，`command` 直接写命令原文，参数全算其他参数；`file-change` 是路径，以及删、加两侧的文本，只有一侧的只写那一侧（`file_edit` 是 `{ path: 'path', removed: 'oldText', added: 'newText' }`，`file_write` 是 `{ path: 'path', added: 'content' }`）。`result` 写明各项取自结果（JSON 对象）的哪个键，`a.b` 取嵌套的键：`command` 的是退出码（`exec` 是 `{ exitCode: 'exitCode' }`），退出码不为 0 时工具卡记为失败、写明退出码，没写 `result`、结果不是 JSON 对象或那一项不是整数时不看退出码；`file-change` 的是改动的起始行（`file_edit` 是 `{ line: 'editedLines.start' }`，`file_write` 是 `{ line: 'writtenLines.start' }`），调用结束后差异的两侧都从这一行编号，没写 `result` 或取不到整数时不编号。种类是宿主维护的封闭集合，以后按加法加。

会话服务（[plugin-session-server](../plugins/plugin-session-server.md)）经 `getAll()` 取声明，在调用所在会话看得见的登记里按 alias 或露出的名字找到那一条，从参数里逐字取出各项、工具返回时从结果里取退出码（取在 agent 截断过长的结果之前）：工具卡带解析好的展示（会话协议 tool-call 条目的 `display`，命令类另带没用在命令与目录上的其他参数），审批卡的事实按它取命令、工作目录与 diff。没声明、种类不认识、声明的命令或路径不是字符串时，界面走通用卡，审批卡逐字列出全部参数；前端不写工具名清单。

## ToolCallContext

`handler` 的第二参，描述这次调用发生在哪里、以谁的身份：

```ts
interface ToolCallContext {
  sessionId: string;
  userId?: string;                                  // 物理发言者（会话语义）：这一轮各条输入的发言者相同时是他
  platform?: string;                                // 会话所属平台
  people: TurnPeople;                               // 这一轮的人（api-authority），必填；空列表即没有人
  selection?: ToolSelection;                        // 这个会话选给模型的工具（分组与单个工具的开关）
  acceptsImages?: boolean;                          // 这次调用的主模型能亲眼看图
  contextWindow?: number;                           // 这次调用的主模型的上下文窗口（token）
  resultMaxTokens?: number;                         // 这次调用的结果至多交给模型这么多 token，超过的从尾部截掉
  signal?: AbortSignal;                             // 调用方回合的中止信号
  inbound?: InboundTurn;                            // 调用所在的入站回合（source、发起它的那一轮 fromTurn、入站消息 id messageId；类型见 api-authority），只由 agent 工具循环填写
  turnId?: string;                                  // 调用所在回合的 id，只由 agent 工具循环填写
  callId?: string;                                  // 这次调用的 id，只由 agent 工具循环填写
  output?: (text: string) => void;                  // 执行中的输出口，执行器给每次调用一份
  keep?: () => Promise<string | undefined>;         // 留下写进 output 的全文，执行器给
  approveFor(judgments: readonly Judgment[], reason?: string): Promise<Verdict>; // 取用判定，执行器给每次调用一份，声明了 touches 的工具用
  escape?: SandboxEscape;                           // 这次调用写的出沙箱申请，执行器核对写法后给，只给声明了 sandboxed 的工具
}

/** 调用方交给执行器的上下文（ToolService.execute、agent 的工具钩子）：approveFor 与 keep 由执行器给，escape 由执行器从调用的参数里取 */
type ToolCallRequest = Omit<ToolCallContext, 'approveFor' | 'escape' | 'keep'> & {
  onStart?: () => Promise<void>; // 轮到这次调用、开始做时执行器调一次，见「同一步里的先后」；不交给处理函数
};
```

`people` 是这一轮的人，与 `platform`、`userId` 解耦，不带等级。agent 按 api-authority 的 `originTurnOf` 在每批工具调用开始时拼；叠进来的人从下一批起带上，已执行的不追溯。执行守卫每次判时按名单里各人此刻的等级与权限组裁决（参考实现见 [plugin-authority](../plugins/plugin-authority.md#一轮的人)）。不在入站回合里的调用方填它代谁执行的名单：工作流填运行身份的名单，mcp-server 填 `[{ platform: 'mcp', userId: 'mcp-client' }]`，没有人的填空列表。`userId` 只在这一轮各条输入的发言者相同时有；续做的一轮没有发言者时取发起它的那一轮的，工具眼里是发起它的人在调。

`approveFor(judgments, reason?)` 给声明了 `touches` 的工具用：处理函数在做之前调一次，交这次要碰的全部目标各自的判定（api-authority 的 `Judgment`：别的会话的由会话管理的 `accessOf` 给，本机的由触及凭据给；没有要判的目标的交空列表）。执行器连同这次调用交给执行守卫判门槛、确认与出卡（见 [api-authority](./api-authority.md#守卫流程-门槛、确认与出卡)），过了回 `{ ok: true }`，过不了回它的原因。`reason` 是模型在调用之前料不到、没在调用里写原因的事写在卡上的原因（如命令跑完才查出新建了受保护的文件），调用里写了的用它写的。调用不在回合里的（工作流、mcp-server）同样经守卫。守卫不在时等同人人都是默认等级、没人能确认：判定里有拒的照样回第一个拒的原因；有对这一轮的人在范围外的（api-authority 的 `withinScope`）或要问的（带 `ask`）一律拒绝，原因写明需要权限插件，它们要人批；其余按声明判，同其余工具在处理函数之前的那一道：门槛高于默认等级或要确认的拒绝，范围内门槛不看。执行器在处理函数之前不过守卫，声明了的处理函数要在做之前调它。第一方声明了的有：碰本机的文件、命令、下载、办公、技能与用户工具编写、工作流定义与 MCP 开关的工具（交触及的判定）；读别的会话的工具，如 `session_get_history` 与 `onebot_get_session_history`（都经会话历史服务的 `getHistory`，它交目标会话的判定）、`onebot_get_msg`、`onebot_get_forward_msg`、`send_attachment`、`analyze_image`、`read_uploaded_file`，以及一次搜很多会话的 `recent_messages`、`session_search_messages`、`memory_recall` 与关系图读图的工具（交参数 `sessions` 点名的各会话的判定，没点名的交空列表）；操作别的会话的工具，如 OneBot 按群号或 QQ 号对窗口做事的工具与 `scheduler_create_job`；删、停、恢复定时任务（交任务的判定）。各工具碰哪些范围见它所在插件的文档。直接调处理函数的调用方要给一份。

`signal` 由调用方传回合的中止信号。处理函数拿到的不只随回合中止：普通工具拿到的另随这条登记撤回（所属插件停用、重启）中止，中止原因是「工具 X 已撤回登记」；可转后台的工具拿到的是执行器给这次调用的信号：在前台时随回合一并中止，转到后台之后只随停止、工具撤回登记与执行器停用中止。所属插件关闭时，它的清理等它在跑的处理函数落定之后才开始：处理函数要随这个信号停下，不要等要所属插件关完才落定的事（如改所属插件自己的配置并等它重载完），否则关闭一直等它。

`output` 由执行器填写，调用方不填。工具执行中把输出写进它：调用在入站回合里（`inbound` 在）且有 `turnId` 与 `callId` 时转成 `tool:output` 推给界面，一次调用推出的总量不超过 64 KiB；可转后台的调用另留下来，后台任务的最后一行、最后输出时间与取输出都取它，处理函数返回之后写的不收。工具结果照旧在调用结束时一次给出。

`keep` 给结果只给得出一部分的工具用：在返回之前调它，留下写进 `output` 的全文，等它交回再返回，把交回的那一句「全文怎么取」写进结果。执行器只给对话回合里可转后台的调用，会话单独关掉了 `background_output` 的不给；没留下时（记忆服务不在或写不进去）交回 `undefined`。

`inbound` 用来正向判断「这次调用来自由入站消息驱动的 agent 回合」：

- 只有 plugin-agent 的工具循环填写它，`source` 取那条入站消息的 `IncomingMessage.source`：真人消息为 `undefined`，定时任务、闲置触发、宿主通知等内部注入为注入方标识。
- 工作流的 tool 节点、mcp-server 等自己构造上下文的调用方不填，`inbound` 缺省。
- 需要「真人当面发起」判据的工具，应把 `inbound` 缺省当作不满足，并拒绝 `inbound.source` 非空的调用。只看这一轮的人分不出来：定时任务注入的回合的人是建它那一轮的人。

`inbound.messageId` 是这一轮最近一条输入的平台消息 id（`IncomingMessage.messageId`，平台适配器填写，没有的不带）。转到后台的调用结束时，执行器把它写进结束通知的 `hostNotice.replyTo`，她回复通知时引用这条消息。

`turnId` 与 `callId` 同样只由 agent 工具循环填写，与 `inbound` 同时出现。`turnId` 是所在回合的 id（见 [api-agent](./api-agent.md#回合-id)）；`callId` 由 agent 为每次调用生成、全局唯一（模型生成参数时报过进度的，用那时随进度推出的那一个），不取模型给的 tool call id——模型给的 id 不保证唯一，例如有的 provider 用毫秒时间戳加序号拼出来，并发的两轮会撞上。

`acceptsImages` 是这次调用的主模型能不能亲眼看图。第一方 agent 按模型服务给这个模型登记的能力填：端点报告了视觉能力，或在模型服务的「单模型能力覆盖」（`modelCapabilities`）里写了 `vision`；第三方 agent 要按同一事实填。为 `false` 时能出图的工具退回文字结果（浏览器截图回 `ref` 与说明，`analyze_image` 按看图方式交识图模型的描述或回看不了的原因），调用方也不把结果里的 `images` 交给模型：工具不守约照样回了图，第一方 agent 只把文字结果交给模型。缺省为 `false`：mcp-server、工作流等只读 `content` 的调用方拿不到图。

`contextWindow` 是这次调用的主模型的上下文窗口（token，模型服务登记的 `contextLength`），按窗口比例定量的工具据它算（如技能插件的已加载技能总量上限）。第一方 agent 的工具循环填；mcp-server、工作流等不在模型回合里的调用方没有。

`resultMaxTokens` 是这次调用的结果至多交给模型的 token 数，按 api-llm 的 `estimateTextTokens` 估，超过的调用方从尾部截掉。一段一段给内容、结果里写明给到哪里的工具要据它定一段多长：结果被截短的话，写明的位置就比模型看到的靠后，照着接着取会漏掉中间。第一方 agent 的工具循环填（窗口乘 `toolResultMaxRatio`）；不截的调用方没有。

## 会话选的工具

```ts
/** 单个工具的开关：键写工具名（管所有叫这个名字的登记）或 alias（只管那一条），两项都写了时 alias 的为准 */
type ToolSwitches = Readonly<Record<string, 'on' | 'off'>>;

interface ToolSelection {
  readonly groups: readonly string[];   // 启用的分组，'*' 为全部分组
  readonly switches: ToolSwitches;
}

interface ToolService {
  /** 这个会话选给模型的工具；platform 是入口平台，只对没有出生平台的会话起作用 */
  selectionOf(sessionId: string, platform?: string): ToolSelection;
}
```

一条登记选上与否：开关里有它的 alias 按那一项，否则有它的原名按那一项（`on` 选上，`off` 不选）；都没有时按分组：命中 `groups` 里的一个（或 `groups` 有 `'*'`）时选上。开关越过分组：单独开的工具分组没开也选上，单独关的工具分组开着也不选。登记时没写分组的归进 `other`（其他），由工具服务自己登记，和别的分组一样开关。两种工具没有分组，随别的工具一起给，自己也认开关：声明了 `lookup` 的（没写分组时）在选上的里有别的工具时给，四个后台任务工具在选上的里有可转后台的时给，其中取全文的 `background_output` 在全文留得下时有别的工具就给。

分组与开关是 [plugin-tools](../plugins/plugin-tools.md) 的可按会话覆盖的字段 `enabledToolGroups` 与 `toolSwitches`（分组没有作者默认，哪一层都没设时，在本机（WebUI、终端）建的会话开全部分组，别的会话开默认开的几组；开关默认是空表），提供者经 `selectionOf` 交出这个会话的生效值，第三方工具注册表要实现它。agent 按它取给模型的清单，并填进 `ToolCallContext.selection`：`execute` 在调用方给了 `selection` 时只执行选上的，没选上的与不存在的回同一句「未找到」；不给时不过这道闸（mcp-server、工作流的 tool 节点）。两项放在一个对象里一起交：只传分组的调用方会漏掉开关，单独关掉的工具就又够得着了。

分组经 `registerGroup` 登记：

```ts
interface ToolGroupInfo {
  name: string;                  // 分组标识，如 'system'、'onebot'
  label: string | TextRef;       // 显示名
  summary?: string | TextRef;    // 给人看的一句概述：WebUI 设置里分组选项下的说明，没有时不显示
  description?: string;          // 只给模型（能力目录与工具搜索），不进界面
  byDefault?: true;              // 默认开：会话没设工具分组时，不在本机建的会话（聊天平台的、内部的）开的就是这些组
  pluginName: string;            // 登记它的插件，由门面填
}
```

## 描述符与绑定门面

```ts
interface BoundTools extends ToolService {
  register(tool: Omit<RegisteredTool, 'pluginName'>): () => void;
  registerGroup(group: Omit<ToolGroupInfo, 'pluginName'>): () => void;
}

function withToolGroups(bound: BoundTools, groups: string[]): BoundTools;
```

`tools` 是登记型能力：`register` / `registerGroup` 走 `registrar`，同名替换、提供者换人整体重挂、关闭后拒收。这次激活关闭时先撤回它的登记、等交给了处理函数的调用落定，再进它的清理（`onDispose`）。查询与执行经业务句柄转发给选中的那一家：`tools.use.getDefinitions(...)`、`tools.use.execute(...)`。

`withToolGroups` 接 `tools.use`，只覆盖 `register`，其余沿原型链落到原接口，跟着提供者换人。不要对象展开一份 `BoundTools`——提供者的成员经原型链上的活句柄转发，展开只得到 `register` / `registerGroup`。

同一激活内同名是替换语义（工具按名字加场所，分组按名字）：新登记顶掉旧登记，旧登记的退订闭包随即失效，不会误删新登记；名字相同、场所不同的两条工具都留着。

## 事件（EventMap）

```ts
'tool:execute': [{
  sessionId: string;
  turnId: string;   // 所在回合
  callId: string;   // 这次调用，同 ToolCallContext.callId
  platform?: string;
  toolName: string;
  args: Record<string, unknown>;
  phase: 'queued' | 'start' | 'end';
  result?: string;  // 仅 phase='end'
}]
```

只由 agent 工具循环发出，开始与结束按 `callId` 配对，模型发出的每一次调用都有一对：参数不是合法 JSON 对象、执行前的钩子出错这类没有执行就失败的，与没轮到就收掉的（这一轮停下、工具服务停用），开始与结束挨着发，结束的 `result` 是回给模型的错误。交给工具服务时要排在同一步里前面几次后面的，先发一条 `queued`，轮到了才发 `start`。会话服务（plugin-session-server）据此给出工具卡，`callId` 就是卡片的 `itemId`；模型生成参数期间，流式片段的工具调用进度已带上同一个 `callId`（见 [schema-message](./schema-message.md)），卡片在那时就出现。

```ts
'tool:output': [{
  sessionId: string;
  turnId: string;
  callId: string;   // 同 ToolCallContext.callId
  text: string;
}]
```

工具执行中的流式输出（工具写进 `ToolCallContext.output` 的文字），在这次调用的开始与结束之间发出，只给界面看：不进模型、不落库，工具结果照旧在调用结束时一次给出。只有 agent 回合里的调用（`ToolCallContext` 带 `turnId` 与 `callId`）才发；转到后台的调用此后不再发，进度看后台任务登记。

```ts
'background:changed': [{ task: BackgroundTask } | { removed: string; sessionId: string }]
```

后台任务登记变了：开始、结束、最后一行与最后输出时间变化（带变了的任务），或删掉（带任务 id 与所在会话）。

## 工具结果的结局

```ts
function integerIn(result: string, key: string): number | undefined;
function exitCodeOf(display: ToolDisplay | undefined, content: string): number | undefined;
function toolFailed(result: string, exitCode?: number): boolean;
```

`integerIn`：结果（JSON 对象）里 `key` 那一项的整数值，`a.b` 取嵌套的键；结果不是 JSON、那一项不是整数时没有。

`exitCodeOf` 只为 `command` 类工具读取退出码。展示声明给出 `result.exitCode` 时，它用 `integerIn` 从工具结果中读取该路径的整数。没有展示声明、没有指定路径或取不到整数时返回 `undefined`。

`toolFailed` 在结果是带 `error` 的 JSON 对象或退出码非零时判为失败。工作流据此判定工具节点的结果。执行器判后台任务的结局、记每次调用的执行日志（失败按 warn 记「执行失败」与原因（失败的结果交回模型处理，被拒的审批、退出码不为 0 的命令都走这里），成功才记「执行成功」；调用已中止的，如停掉的后台命令，记「执行中止」，与后台任务落成 `stopped` 同一口径）与会话服务判工具卡的状态共用这一份，模型、日志与界面看到同一个结局。

## 后台任务登记

```ts
interface BackgroundTask {
  id: string;
  sessionId: string;
  kind: 'tool-call';                 // 宿主维护的封闭集合，以后按加法加
  label: string;                     // 显示名：工具调用是工具名
  call: { tool: string; args: Record<string, unknown>; turnId: string; callId: string }; // 发起它的那次调用，参数是模型给的原样
  status: 'running' | 'completed' | 'failed' | 'stopped' | 'interrupted';
  startedAt: number;
  endedAt?: number;                  // 应用重启时还在跑的查不出真正的时刻，取读回登记的时刻
  lastLine?: string;                 // 输出的最后一行
  lastOutputAt?: number;             // 最后一次有输出的时刻
  reason?: string | TextRef;         // 失败或被打断的一句原因：失败的取自结果里的 error（原文），被打断的是宿主写的文字对象
  exitCode?: number;                 // 命令的退出码：声明了 command 种类展示、结束时取得到才有（随登记落盘）
  result?: ToolExecutionResult;      // 结束的任务：工具的结果（不随登记落盘，清空所在会话的消息历史时去掉）
}

interface BackgroundTaskService {
  list(filter?: { sessionId?: string }): BackgroundTask[];
  output(id: string, after?: number): Promise<{ text: string; end: number; truncated: boolean } | undefined>;
  stop(id: string): Promise<BackgroundTask | undefined>;
  moveToBackground(sessionId: string, callId?: string): number;
}

export const backgroundTasks = defineService<BackgroundTaskService>('background-tasks');
```

由 [plugin-tools](../plugins/plugin-tools.md) 提供，现在唯一的登记方是它的执行器（转到后台的工具调用）。会话服务（[plugin-session-server](../plugins/plugin-session-server.md)）把它投影成会话协议的后台任务（[api-session-protocol](./api-session-protocol.md#后台任务) 的 `background/*`），不下发参数与结果。

**局限：** 契约只有列出、取输出、停止与手动转后台，没有登记的口。别的插件自己的长任务进不了 WebUI 的「后台」标签与运行状况的「正在运行」，第三方的替代面板也只看得到转后台的工具调用与子会话。通用的登记口（经 registrar 登记、随激活撤回，执行器也改走同一个口，`kind` 按加法加一个通用种类）等出现执行器之外的第一个登记方时再开。

- `list`：在跑的与保留的结束的任务（每个会话留最近 20 条结束的），给 `sessionId` 时只列这个会话的。
- `output`：`text` 是 `after` 之后的输出；`end` 是至今的输出总字数，下次带作 `after` 只取新增的。`after` 之后的给不全时（一次至多给末尾 64 KiB，或有没留下的）`truncated` 为 true，`text` 是给得出的最后一段、不接在 `after` 后面，一点没留下时是空串。Aalis 重启前的任务取留在记忆服务里的，读不出来时抛错。
- `stop`：中止并等它落定（宽限 3 秒），回落定后的任务；宽限内没停下的仍是 `running`，之后停下时记为 `stopped`。被停止的不通知。
- `moveToBackground`：把这个会话里在前台跑的可转后台调用当场转到后台，给 `callId`（`ToolCallContext.callId`）只转那一次，不给转这个会话里的全部。结果与等满让出时限转后台相同：登记成任务、先回给模型、结束时通知。守卫的判定还没回来的（等人批）先记下，判定过了当场转，没过的在前台落定。回收下的个数；不认识的、同一步里还没轮到的、已在后台的、不可转后台的、不在对话回合里的与正在中止的不算，没有可转的回 0、什么都不改。
- 结局：结果带 `error` 或退出码不为 0 为 `failed`；`stop` 停的为 `stopped`；工具撤回登记、执行器停用、重启时还在跑的是被打断，为 `interrupted`；其余 `completed`。

### 结束通知

```ts
export const BACKGROUND_TASK_NOTICE = 'background-task';

type BackgroundTaskNoticeFacts = {
  tool: string;                      // 工具名
  status: 'completed' | 'failed';    // 只有正常结束（含失败）的才通知
  durationMs: number;                // 用时
  exitCode?: number;                 // 失败的命令取得到退出码时带上
};
```

任务正常结束（含失败）时，执行器向发起它的会话注入一条宿主通知（[schema-message](./schema-message.md#宿主通知-hostnotice)）：`hostNotice.kind` 为 `BACKGROUND_TASK_NOTICE`，`id` 为任务 id，`facts` 为 `BackgroundTaskNoticeFacts`；正文写给模型，只写同样的事实，结果与输出由模型用 `background_output` 取。通知的身份、引用与链只延续一层等约定见 [plugin-tools](../plugins/plugin-tools.md#转后台与后台任务)。界面按 `BACKGROUND_TASK_NOTICE` 认出结束通知（会话协议的通知条目带 `noticeId` 与 `facts`，见 [api-session-protocol](./api-session-protocol.md)），按事实画成一行状态，不显示写给模型的正文，也不认工具名。

## 典型用法

```ts
import { tools, withToolGroups } from '@aalis/api-tools';
import { definePlugin, optional } from '@aalis/core';

export default definePlugin({
  name: '@acme/plugin-example-tools',
  uses: { tools: optional(tools) },
  apply({ tools }) {
    const grouped = withToolGroups(tools.use, ['custom']);
    grouped.register({
      definition: {
        type: 'function',
        function: {
          name: 'echo',
          description: '原样返回 text',
          parameters: {
            type: 'object',
            properties: { text: { type: 'string' } },
            required: ['text'],
          },
        },
      },
      policy: { level: 0, confirm: false },
      handler: async args => String(args.text ?? ''),
    });
  },
});
```

登记不强制把 `tools` 标成 required：绑定门面在提供者未就绪时排队，就绪后挂上。若还要读 `getDefinitions` / `getAll` / `execute`，应 `uses: { tools }`（required），经 `tools.use` 调用（缺席规则见 [选择层与业务层](../core/context.md#选择层与业务层)），或先看 `tools.present`。

## 实现者

- [@aalis/plugin-tools](../plugins/plugin-tools.md) —— `tools` 服务本体（注册表、分组、执行守卫、执行器）与 `backgroundTasks`
- [@aalis/plugin-tool-system](../plugins/plugin-tool-system.md) —— 往里注册 `system` 一个工具组（含 shell / 文件 / 系统信息 / HTTP 四类工具）

## 相关

- 权限校验见 [api-authority](./api-authority.md)
- storage URI 体系见 [api-storage](./api-storage.md)
