# plugin-commands — 指令系统

**包名**: `@aalis/plugin-commands`  
**源码**: `packages/plugin-commands/src/index.ts`

## 概述

内置指令注册与执行系统，支持指令前缀配置、递归子指令和声明式参数/选项解析。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-commands',
  uses: {
    commands: optional(commands),
    gateway,
    memory: optional(memory),
    agent: optional(agent),
    authority: optional(authority),
    tools: optional(tools),
    plugins: optional(pluginsService),
    contributions: optional(contributions),
    i18n: optional(i18n),
    restart: optional(hostRestart),
    shutdown: optional(hostShutdown),
    events,
    hooks,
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
| `commandPrefix` | string | `'/'` | 指令前缀：指令触发前缀，设为空字符串可使用纯关键词触发 |

## 内置指令

| 指令 | 参数 | 说明 | 门槛与确认 |
|---|---|---|---|
| `/help` | `[name]` | 无参时列出你能用的顶层指令（子指令只显示个数）；带指令名时显示用法详情，空格和点两种写法都可以，如 `/help clear all` | 0 级 |
| `/status` | — | 系统状态：插件在跑与出错的个数（插件管理服务不在时不写这一行）、已注册的工具数与指令数，末尾写「逐项检查用 /doctor」。不列服务名 | 0 级 |
| `/clear` | `[--type/-t <type>]` | 清空当前会话指定类型；默认全部类型；清了消息历史时它的子会话一并删除 | 1 级，要确认 |
| `/clear all` | `[--type/-t <type>]` | 【危险】清空全部会话中指定类型的内容；不指定类型时清空全部类型 | 2 级，要确认 |
| `/shutdown` | — | 关闭应用：先把「正在关闭应用…」发到发指令的会话（适配器交回投递回执的，等回执结算，最多 90 秒；发没发成都照常关机），再经宿主的 `host-shutdown` 服务关机（与 Ctrl+C 同一条停机，受停机的等待上限管）。宿主不提供时回报失败。注入的 `/shutdown` 也先发这一句，同样发到指令所在的会话、按它的平台出站 | 2 级 |
| `/restart` | — | 重启应用：与 `/shutdown` 一样先把「正在重启应用…」发到发指令的会话、等回执结算（最多 90 秒），再经宿主的 `host-restart` 服务重启。宿主不提供时回报失败。注入的 `/restart` 也先发这一句，平台的取法同 `/shutdown` | 2 级 |

`/model`、`/stop` 由 plugin-agent 注册，`/tools` 由 plugin-tool-system 注册，`/authority`、`/level`、`/perm` 由 plugin-authority 注册，详见各自页面。

单条指令的等级与确认可在 plugin-authority 配置中按能力键 `command:<点路径>`（如 `command:clear.all`）覆盖，见 plugin-authority 文档。

处理函数抛错时回「指令执行失败：…」并记 error；抛的是中止原因（`name` 为 `AbortError`，如所属插件停用、停机时随它这次激活的信号停下）时回「指令 /… 已中止」，不记 error。

## 帮助

`/help` 概览、`/help <指令>`、`<指令> -h`（或 `--help`）、裸敲分组（如 `/relation`）与选项写错时附的用法，都只列调用者能用的指令。判据与执行同一份：有 plugin-authority 时按它的 `authorize`（等级、权限组、`authorityOverrides` 与 `deniedCapabilities` 一并生效，确认不算），没有或停用时按下文的 fail-closed。用不了的指令在帮助里当作不存在：`/help <它>` 与指令不存在时回同一句「没有指令 …」；`<它> -h` 与裸敲子指令都用不了的分组回的也是这一句（不存在的指令后面写 `-h` 不算指令，消息交给后续处理，指令系统不回话），子指令都用不了的分组不列；概览里不提还有多少条看不到。直接执行用不了的指令时，拒绝提示照旧点名指令（「权限不足："command:shutdown" 需等级 2（当前 0）」）。指令自己在运行时另设的限制不算在内，如 `/mode <档位>` 写档位另按会话设置这一项的门槛（只有 owner）判：1 级成员的帮助里列着 `/mode`，改档位时才被拒。

同名指令被压住的层以 alias 另列一行（见 [api-commands 的「同名」](../api/api-commands.md#同名)），说明照它这一层的，看不看得见按它这一层的权限判（`authorize` 带上 alias）。

回复是各平台通用的纯文本，按这条指令所在会话的语言渲染（说明先渲染、再取第一句作摘要）；QQ 与终端原样显示，WebUI 的时间线里画成一张卡，只认段落与列表，其余写法照原文显示（回复里会回显调用者敲的原话），所以写法两边都读得清：一行一条的 `- ` 列表，选项的取值缩进两格列在下面，段落之间空一行；不用加粗、反引号、代码围栏与空格对列。概览每行是「指令 — 描述的第一句 · 子指令数」，末尾提示「详情：/help 指令名，或在指令后加 -h」；详情依次是标题（完整描述）、用法、示例、参数、选项、子指令。指令登记了 `usage` 时详情整段用它。这些帮助的回复记进会话历史时是当时渲染好的文字：换了语言之后，会话历史里的帮助回复仍是当时的语言，回文字对象的指令回复按新的语言显示。

输入框的指令菜单经 `listFor` 取列表（见 [api-commands](../api/api-commands.md)）：与 `/help` 列同一批、过滤同一份，列的是调用者能用的、有处理函数的指令（`help` 自己也在内），被压住的层同样另列一项、写它的 alias；说明同样按这条指令所在会话的语言渲染、取第一句。

## 只认人亲手写的文字

指令只从两种消息里解析：不带 `source` 的真人入站（平台适配器、WebUI 与终端），与声明了 `ownerApproved` 的注入。其余带 `source` 的注入不论 `source` 写成什么，正文都不当指令，按普通消息往下走、交给她。带声明的注入问不到发出者：这一轮的人都是 owner 的账号时指令免确认，否则要确认的指令直接拒；等级按消息的 `people` 判，结果写日志、不回发（`/shutdown` 与 `/restart` 例外：它们先在会话里说一句再请宿主，见上表）。判据与为什么这样挡见 [security-model](../concepts/security-model.md#注入的文字不执行指令)。

## 先后

一个会话里的指令与消息按到的先后处理。指令默认排队：在 `inbound:command` 相位经网关的 `preceding` 等这个会话里排在它前面的都处理完（判完要不要回；交给了 agent 的，在跑的一轮与排着的输入开的几轮都结束）才执行，要确认的也到这时才问；它执行完之前后到的照常记进聊天记录、照常判，但不交给 agent，不插进在跑的一轮，也不跟着前面的输入一起开轮。所以一轮在跑时敲的 `/mode` 等这一轮结束才改，回复在这一轮之后；排着的 `/clear` 清的是它之前的，之后发的话清完照常处理。等的期间会话被删了的不执行、不回话。不排队的只有 `/stop`（声明 `immediate`，见 [api-commands 的「先后」](../api/api-commands.md#先后)）：它要停的正是前面在跑的一轮。意图确认的回复不是指令，到了当场认。

## 开头对她的 @

在群里 @ 她或引用她的消息发指令、回[意图确认](#意图确认)时，QQ 客户端会在正文开头插一个对她的 @。判前缀与判 `y` 之前先去掉开头这一个（适配器写下的 `<at self …>` 标记，schema-message 的 `AT_SELF_PATTERN`），`@她 /stop` 与引用她的消息发的 `/stop` 照常是指令，`@她 y` 照常算确认，私聊同样。只认开头、只认这个结构化标记：开头 @ 的是别人时照旧当普通消息，回意图确认时算回了别的、取消。

## 意图确认

声明了 `confirm` 的指令（如 `/clear`）由人亲手输入时，执行前在同一会话里问发出者本人「确认执行 /clear 吗？」。只认这个人在这个会话里的下一条消息：回 `y`（或 `yes`，不分大小写）即执行，回别的取消；这条回复在 `inbound:command` 相位被吞掉，不进入后续相位，不会叠进在跑的一轮或排队。别人的消息、发出者在别的会话里的消息、带 `source` 的注入都不算回复，照常往下走，交给 agent 的排在这条指令处理完之后（见「先后」）。60 秒不回即取消；插件停用或重载时，等待中的确认当即取消。

处理函数执行到一半才知道要问的事（如 `/diff` 经判定要问的项）经 `argv.session.confirm(question)` 问，走同一个入口：问句由处理函数给，之后接上同一句怎么回与时限，回 `y` 为确认，其余同上。没有它的（注入的指令、适配器没给发出者的消息、直接调 `execute`）问不到人，由处理函数自己决定怎么办。

这是意图确认，不是 owner 审批：1 级成员在私聊里用 `/clear` 清自己的记忆照样能确认。创建者是 owner 的定时任务触发的指令免确认；创建者不是 owner 的任务里需要确认的指令直接拒；适配器没给发出者（`userId`）的真人消息问不到人，需要确认时直接拒。确认要不要做由 plugin-authority 的执行守卫判定（含 owner 在 `authorityOverrides` 里改的确认），见 [plugin-authority](./plugin-authority.md)。

权限守卫由 plugin-authority 激活时注入、停用时摘掉。未安装或停用了 plugin-authority 时指令系统按 fail-closed 处理：等同所有人都是默认等级、没人能确认，门槛高于默认等级或要确认的指令一律拒绝并提示缺少权限插件，其余指令照常执行。上表中除 `/help`、`/status` 外的指令因此都不可用，`/help` 也只列出能用的这些。

## 选项解析形式

执行时按命中节点声明解析选项：

- `--name value`
- `--name=value`
- `--flag` / `--no-flag`（boolean 显式开/关）
- `-t value`（短名在 option 的 syntax 字符串中声明，如 `.option('type', '-t <type:string[]>')`）
- `string[]` 支持重复传入或逗号分隔，如 `-t vector -t image`、`--type context,vector`
- `-h` / `--help`：保留给帮助，任何指令后面写它（`--` 之前）都回这条指令的用法，其余参数不管、不执行（聊天里的一行引号没闭合时先回引号没闭合）
- 选项名本身以 `no-` 开头的（如 `--no-llm`）按全名取；没有这个名字时 `--no-x` 才当作关掉布尔选项 `x`
- 负数（如 `-1`）没有同名短选项时按位置参数处理，如 `/level onebot:30001 -1`

一行输入按空白拆成参数：引号里的整段是一个参数（空的引号是一个空参数），紧挨着的几段连成一个，如 `"hello world"` 是一个参数；`--` 之后的内容全部按位置参数处理。引号与反斜杠照她运行所在的那台机器的系统终端的写法读（路径是那台机器上的路径，写法跟着它走）；看的是主机的系统，不是发消息的人手上的设备：

| 主机的系统 | 引号 | 反斜杠 |
|---|---|---|
| macOS、Linux | 单引号与双引号都成段；单引号里全部原样 | 引号外转义下一个字符（`My\ Files` 是一个参数）；双引号里只转义双引号与反斜杠，别处原样 |
| Windows | 只有双引号成段，单引号是普通字符 | 普通字符（`C:\proj` 原样）。只有紧挨在双引号前面的一串例外：两个算一个，剩单的一个把那个双引号变成普通字符（`\"` 是一个双引号；以反斜杠结尾又要加引号的路径写成 `"C:\My Files\\"`） |

行尾单独的反斜杠原样。只认引号与反斜杠，变量与通配符都是普通字符。

引号开到行尾没有闭合的一行回一句引号没有闭合的报错，不执行，也不进入权限确认；没命中任何指令的一行照旧当普通消息。紧挨在双引号前面的反斜杠会让它不算收尾（Windows 上加了引号又以反斜杠结尾的路径 `"C:\dir\"` 就是这样）：那里的反斜杠写两个。macOS、Linux 上参数里单独的一个撇号（`don't`）也是没闭合的引号：整段加双引号，或在撇号前面加反斜杠。

位置参数收完还多出来的词不会被忽略：回「未知子指令或多余参数」并提示用 `/help <指令>` 查看用法，不执行，也不进入权限确认；分组后面写错的子指令名同样这样报。调用者用不了的指令在帮助里当作不存在，报错里不带去看帮助的那半句；子指令都用不了的分组照旧回「没有指令 <分组>」。如把 `/clear all` 敲成 `/clear al`，写成 `/clear -t context vector`（`-t` 只取下一个词，`vector` 成了多余的词），都不会按 `/clear` 执行清理；带空白的一个参数没加引号时同样报错，不会只拿前半截去执行。收余下全部内容的位置参数（`text`）没有多出来的词。

## `/clear` 类型

`/clear` 通过 `memory:clear` hook 让各插件参与清理。本插件自身只负责 `context` 中的消息历史（经 memory 服务清空，含归档），其余内容由对应插件的中间件处理。清消息历史时（指定了 `context` 或不指定类型）整条清理经 agent 的 `clearing` 先停下并按住这个会话（`/clear all` 是全部会话）再清（见 [api-agent](../api/api-agent.md)）；agent 不在时照常清。清理类型由处理它的插件经贡献点 `memory:clear-type` 登记（见 [api-memory](../api/api-memory.md)）：`-t` 只认登记了的类型，`/help clear` 在 `--type` 选项下按登记表现取、逐项列出（`all` 在前，同一类型几家登记只列一次，显示名取收集次序里第一家的）。装了新插件就多一项，第三方类型同样选得中，插件停用后它的类型随之不认。没有贡献点插件（plugin-contributions）时只认 `all`，带别的类型一律回「未知清理类型」，不带类型的 `/clear` 照常清。第一方插件登记的类型：

| 类型 | 登记方 | 内容 |
|---|---|---|
| `context` | 本插件 | 消息历史（含归档）与会话上下文：会话摘要、角色状态、已发现工具、待办随它清（这些插件不另登记）；`/clear all` 时另清 OneBot 合并转发原文 |
| `summary` | plugin-memory-summary | 会话摘要 |
| `vector` | plugin-memory-vector | 向量记忆 |
| `image` | plugin-session-manager、plugin-media | 图片：会话附件里元信息种类是图片的（收发的、上传的、绘图产物与截图，见 [plugin-session-manager 的「会话附件」](./plugin-session-manager.md#会话附件)）；plugin-media 另清图片描述缓存（会话级只清键落在本会话附件目录下的描述） |
| `video` | plugin-session-manager、plugin-media | 视频：会话附件里的视频；plugin-media 另清视频描述缓存（视频描述跨会话共享，会话级清理不删） |
| `audio` | plugin-session-manager | 语音：会话附件里的语音 |
| `file` | plugin-session-manager | 文件：会话附件里的文件 |
| `persona` | plugin-persona | 会话角色状态 |
| `checkpoint` | plugin-checkpoint | 检查点（对话回滚存档） |
| `user-profile` | plugin-user-profile | 用户档案（跨会话） |
| `user-relation` | plugin-user-relation | 用户关系图谱（跨会话） |

不指定类型等于全部类型。`context` 只管会话级的短期上下文；向量、用户档案与关系图属于跨会话的长期记忆，不随 `context` 清理，只在指定对应类型或不指定类型时清理：会话级 `/clear` 只删除本会话的向量，档案与关系图只在 `/clear all` 时清理。附件由写入它们的插件清，删除会话时同样由它们清理，不装本插件也清。OneBot 合并转发原文没有会话归属，会话级清理不动它，由适配器按 7 天期限回收。

任何类型都不清会话表（会话名称、父子关系与会话设置，随删除会话清理），只是消息历史清成了时（指定了 `context` 或不指定类型）会话管理删掉被清空会话的子会话，`/clear all` 删掉全部子会话，回执多一行「已删除 N 个子会话」；只清别的类型（如 `/clear -t image`）或消息历史没清成时不删。也不清第三方插件的绑定数据（如 plugin-maimai 的好友码绑定，用 `/maimai unbind` 解除）。各部分数据由归属插件自己清理，插件未安装或未激活时，它的数据不在清理范围内。整体清空命名空间的部分（用户档案与指令、关系图、摘要、待办、合并转发原文）连同记忆后端里读不出的条目（手改或损坏的数据）一并删除，带条数的回执包含它们，日志另记一条 info 点名这些条目；第三方记忆后端没有实现 `listMetadataKeys` 时，读不出的条目留在库里。

回执逐行列出各部分的结果。用 `--type` 显式指定的类型登记了、却没有一行标注它（处理它的插件这次没出结果，如存储不在时的绘图产物）时，回执另加一行说明该类型未清理；不指定类型时不加这类说明。判断依据是各插件在 `memory:clear` 结果行上标注的 `type`（见 [记忆服务](../services/memory.md)）。会话级 `/clear` 显式指定 `user-profile` 或 `user-relation` 时，由画像与关系图插件各回一行未清理，写明是跨会话数据、只在清理全部会话时清。

要清消息历史（指定了 `context` 或不指定类型）而没有在运行的记忆后端，或 `/clear all` 时记忆后端没有实现 `clearAll`，整条指令不执行、不清任何类型，回执说明原因与怎么办（前者写在 WebUI 插件区启用一个记忆后端，或把它从配置文件的 `disabledPlugins` 里删掉，启用后仍无法启动就用 `/doctor` 看原因）；不含 `context` 的类型照常清理。

示例：

```text
/clear
/clear --type context,vector
/clear -t vector -t image
/clear all --type user-profile
```

## 配置校验

`commandPrefix` 可为空字符串以触发纯关键词指令；显式无效类型会在注册指令前报配置错误，避免悄悄改用 `/`。
