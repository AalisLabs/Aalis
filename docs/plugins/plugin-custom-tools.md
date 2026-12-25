# plugin-custom-tools — 用户工具

**包名**：`@aalis/plugin-custom-tools`  
**源码**：`packages/plugin-custom-tools/src/index.ts`

## 概述

用户写的命令工具，带写工具的工具。工具分两级：

- 全局：本插件的内容目录 `self:/custom-tools/`（数据目录的 `self/custom-tools`），处处可见；激活时建出，登记给[触及](plugin-reach.md)当给命令只读的根（隔离档里命令读得到全局工具的脚本）。
- 项目：每个登记了目录的项目工作区里的 `<root>/.aalis/tools`，只在场所是这个项目的会话里可见；不预先建，写工具时随之建出。

每个工具一个文件夹，里面的 `tool.yaml` 写四样，命令要用的脚本放同一文件夹：

```yaml
name: word_count              # 工具名：字母、数字、_ 与 -，1 到 64 个字符
description: 数一段文字的字数  # 给模型看的说明，非空
parameters:                   # 可选，与模型看到的同一种 JSON Schema 写法；不写时没有参数
  type: object
  properties:
    text: { type: string, description: 要数的文字 }
  required: [text]
command: printf %s "$ARG_text" | wc -m
```

合法的经工具注册表登记：分组 `custom-tools`，声明让位（与插件的工具同名时插件的露出原名，见 [api-tools](../api/api-tools.md) 的「同名、场所与让位」），项目的限场所。登记带上文件夹（api-tools 的 `folder`）：工具注册表的工具页据此写出位置，「删除」删整个文件夹，项目的另有「提升到全局」（全局或任何项目已有同名的报错、不挪，同 `custom_tool_promote`）；这两样是 owner 在工具页上亲手点的，不经触及判定，删与挪限在工具所在那一级的目录之下，做完当场重读涉及的各级。不合法的不登记，在「需要处理」里写明文件路径与原因，改对后下一次读到时清掉并登记。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-custom-tools',
  subsystem: 'tools',
  configSchema,
  uses: {
    tools,
    storage,
    reach,
    process: processService,
    sandbox: optional(sandbox),
    sessionManager: optional(sessionManager),
    webui: optional(webuiServer),
    hooks,
    lifecycle,
    logger,
    config,
  },
  apply(caps) { /* 见源码 */ },
});
```

会话管理不在时只有全局一级。沙箱不在时命令按在沙箱外执行交判定（见下）。WebUI 不在时没有「需要处理」，不合法的照样不登记。

## 配置项

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `maxFileBytes` | number | 200000 | 单个文件的大小上限：`tool.yaml` 超过它的不登记；写工具的工具写下的每个文件也按它先拒超大的。`tool.yaml` 另有固定的上限 8192 个字符，长的脚本写成同一文件夹里的文件 |
| `maxOutputSize` | number | 65536 | 命令的 stdout 与 stderr 在结果里各自最多给这么多字的原文，写明略去多少字的那一句另计；不小于 1 的整数，同 `exec` |

## tool.yaml 的校验

- 只写映射、列表与单个值，嵌套至多 32 层：锚点（`&`）、引用（`*`）、标签（`!`）与 `%` 指令不收，值以这几个字符开头的用引号包起来。
- `name` 合 `^[A-Za-z0-9_-]{1,64}$`；`description` 与 `command` 是非空字符串。
- `parameters` 给了的要 `type: object`、`properties` 是对象；参数名合 `^[A-Za-z_][A-Za-z0-9_]*$`（它是环境变量名的一段），不能是 `_approval`（执行器补进参数表的出沙箱申请），两个参数名不能只差大小写（Windows 的环境变量名不分大小写，`ARG_path` 与 `ARG_Path` 是同一个；在哪个系统上读都按这一条判，提示写明是哪两个）；每个参数及其嵌套属性和数组元素的定义都要写成对象。每一层的 `enum` 如果给出必须是非空数组。`properties` 和 `items` 如果给出都必须是对象，`required` 如果给出必须是字符串数组，每个名字都要在同层的 `properties` 中声明。写了 `type` 时，它只能是 `string`、`number`、`integer`、`boolean`、`array`、`object`、`null` 中的一种，或由这些类型名组成的非空数组，数组内不能重复。整个参数表要能序列化为 JSON。参数定义含正负无穷或 `NaN` 时，插件拒绝登记并提示原因。
- 插件读取和查看定义时按实读字节数核对 `maxFileBytes`，超限的定义不登记也不返回。
- 同一级两个文件夹写了同一个 `name`：文件夹名按码元序在前的登记，后一个不合法。

没有 `tool.yaml` 的文件夹不是工具，不读也不报。

## 跑起来

与 `exec` 同一条执行规则（见 [plugin-tool-system](plugin-tool-system.md) 与 [sandbox 服务](../services/sandbox.md)）：

- 每个用户工具的普通门槛 owner、范围内门槛 0、不声明确认，声明 `touches`（`local:exec`、`local:read`、`local:write`、`local:network`）、`sandboxed` 与可转后台。工具自带 `waitSeconds` 或 `runInBackground` 参数时，登记器将它标为不可转后台。经触及签发这次调用的凭据（会话没有本地效果时回错），经 `prepareCommand` 交判定：沙箱能用时在沙箱里起，沙箱不在或不能用时按「在沙箱外执行」交判定（全机档之外每次出卡给 owner，全机档直接在本机跑）；模型可以在调用里申请出沙箱与联网，同 `exec`。
- 起 `/bin/sh -c <command>`；Windows 上交给 `cmd`，写法与 `exec` 相同：引号原样，只收一行，代码页是 UTF-8，文件夹里的脚本写成 `node "%TOOL_DIR%\run.mjs"`。工作目录是会话的当前目录。参数不拼进命令行：环境另加 `TOOL_DIR`（工具文件夹的真实路径）与参数表里每个给了的参数 `ARG_<参数名>`（字符串原样，其余为 JSON），命令从环境变量取。Windows 上由命令起的脚本自己读：`command` 里写了 `%ARG_…%` 的不合法、不登记，`cmd` 先展开、再认语法，参数里的引号与 `&` 会被当成命令执行。参数表里有、这次没给的参数在命令的环境里不设：基础环境（终端交来的环境快照、owner 的登录环境）里有同名的变量也去掉，命令里 `${ARG_text-缺省}` 取到的是缺省。
- 结果经 `commandResult` 整理，形状同 `exec`（`exitCode`、`stdout`、`stderr`）。
- 展示声明成命令写在定义里的一种（api-tools 的 `ToolDisplay`）：工具卡与审批卡写 `tool.yaml` 里 `command` 的原文，参数列在其他参数里，退出码取自结果的 `exitCode`、不为 0 时工具卡标失败。卡上不写把参数代进去拼出的命令：参数不拼进命令行，拼出来的不是真正执行的那条。

已知的限制：不做密钥管理：工具文件里直接写着的密钥，`custom_tool_show` 看得到（它是 owner 门槛）。

## 生效

- 每一级跟着目录读：先挂递归监听，变动静下来重读这一级；每回合开始时再比对一次各工具文件夹与其中 `tool.yaml` 的修改时间与大小，变了重读（util-node-content-dirs 的 `followDir`）。
- 回合开始时另与会话管理的项目工作区列表对一遍：新登记的项目接上，取消登记的撤下并撤回它的工具；这个会话看得见的各级（全局与会话所在的项目）比对一次、等读着的读完。
- 重读按工具文件夹换：`tool.yaml` 原文没变的不动，变了的先撤旧的登记再登新的，不合法与删掉的撤登记。撤登记中止它在跑的调用（工具注册表的规则），所以命令往自己文件夹里写文件不会中止自己。
- 激活时等第一遍读完才登记写工具的工具。

## 注册工具

「工具编写」组（分组名 `tool-authoring`），五个工具都是 owner 门槛、没有范围内门槛、不声明确认，声明 `touches`（看的 `custom_tool_show` 是 `local:read`，其余是 `local:write`）：

| 工具 | 说明 |
|---|---|
| `custom_tool_create` | 新建工具：会话的场所是登记了目录的项目工作区时落这个项目的 `.aalis/tools/<name>`，别的落全局。`name`、`description`、`command` 必填，可带 `parameters` 与同一文件夹里的文件 `files`；`tool.yaml` 已在时报错不覆盖 |
| `custom_tool_update` | 改 `description`、`parameters`、`command`（给了的换掉），写入或覆盖文件，删掉 `removeFiles` 列的文件（不在的跳过，是链接的删链接本身，有一个是目录就整批拒绝）；名字不能改，改名请重建 |
| `custom_tool_delete` | 删除工具，连同整个文件夹 |
| `custom_tool_promote` | 把当前项目里的工具挪到全局；已在全局的报错 |
| `custom_tool_show` | 看工具：`tool.yaml` 的原文、文件夹里的文件与文件夹路径 |

- 找目标：只在这个会话看得见的登记里找，先按 alias，再按原名取次序在前的（本插件的优先）；找到的是别的插件的回「工具 X 来自 &lt;插件&gt;，只读」，找不到回 `{ error: '工具不存在' }`。不合法而没登记的工具找不到，改它要直接改文件。
- 撞名：新建与提升落下之后会与某个会话里看得见的同名登记撞上就报错、不写。落全局的，任何一条同名登记都算（插件的、全局的、任何项目的）；落项目的，处处可见的与这个项目的算，别的项目的不算。全局新建和提升先等新登记的项目读完第一遍，再检查重名。管理页与工具提升时只排除要挪走的文件夹。同一项目的其他文件夹里有同名定义，哪怕它因重名没有登记，插件也拒绝提升。全局与项目同时新建同名工具时只有一个能成功。
- 校验：新建与修改写之前按上面的 `tool.yaml` 校验与 `maxFileBytes` 先拒；`files` 的每一项都要给字符串 `relPath` 和 `content`，内容可以是空串。路径只能是相对路径，不能含 `..`。写入与删除的路径连同 `tool.yaml` 一起核对，不区分大小写。两项同名、一项要用另一项作目录或附件目标已是目录时，整批不写。修改、删除和提升前，插件核对目录里的定义仍是选中的工具名。查看时，插件发现本次读到的定义已经改名，会拒绝返回并提示重新查看。
- 判定：写之前经 api-storage 的 `localCall` 把要碰的路径一起交[触及](plugin-reach.md)判定，过了经本机文件视图写。新建与修改按每个要写的文件各交一项写、每个要删的文件交一项整个换掉；删除按工具文件夹交一项整个换掉；提升按源文件夹与全局的目标文件夹各交一项整个换掉；查看按 `tool.yaml` 交一项读。全局一级在 `self:/` 下、项目一级在 `.aalis/` 下，都在触及的只有写要批的路径里：全机档放行，其余档要 owner 确认，关闭档（没有本地效果）拒。写错的说明、参数表与命令直接回错，不交判定。
- 修改、删除、查看和提升只接受字符串工具名。新建或提升时，插件先检查撞名再申请审批。等待审批不占用队列。全局与所有项目共用一条写入队列。插件在队列中复查撞名并核对磁盘上的定义，再落盘并重读涉及的目录，完成后才处理下一项。登记在返回之前换好，同一步里排在后面的调用就用新的，不必等监听通知。
- 提升经本机文件视图的 `move`（同一文件系统里改名）：全局目录与项目不在同一卷时失败，回原因。

## 已知限制

- 一次存几个文件，其中一个的位置上是符号链接时，排在它前面的已经存下，到它报错：把那个链接删掉再存一次。用户技能也一样。
