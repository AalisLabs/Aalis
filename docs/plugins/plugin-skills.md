# plugin-skills — 技能注册表

**包名**: `@aalis/plugin-skills`  
**源码**: `packages/plugin-skills/src/index.ts`

## 概述

技能注册表，兼容 Anthropic Agent Skills 标准。每个技能是一个文件夹，含必需的 `SKILL.md`（YAML frontmatter 加 Markdown 正文）与可选的 `scripts/`、`references/`、`assets/` 目录。技能由来源经贡献点 `skills:source` 交来（[api-skills](../api/api-skills.md)）：插件交包里带的，[plugin-custom-skills](plugin-custom-skills.md) 交用户写的。本插件只读不写：读各来源的目录、跟着变动重读，按同名规则算露出的名字，注入技能清单与已加载的正文，提供服务 `skills`。

技能按渐进披露分三阶段进入上下文：Discovery、Activation、Execution。启用哪些技能是可按会话覆盖的字段 `enabledSkills`（[api-session-settings](../api/api-session-settings.md)），三个阶段与 `/skills` 指令都按调用所在的会话取。会话设置是必需依赖：它不在时本插件不运行，不会只取插件配置里的值、让会话里收窄掉的技能照样能用。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-skills',
  apply(caps) { /* 见源码 */ },
  uses: {
    tools: optional(tools),
    commands: optional(commands),
    webui: optional(webuiServer),
    reach: optional(reach),
    sessionManager: optional(sessionManager),
    sessionFields,
    document: optional(ownHostConfig),
    contributions,
    hooks,
    lifecycle,
    logger,
    config,
    provide,
  },
});
```

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `maxSkillBytes` | number | `200000` | 单 skill 最大字节数：SKILL.md 单文件最大字节数，超过的技能不收，避免一次加载过大内容污染上下文。 |
| `maxSkills` | number | `200` | 每个技能目录的技能数量上限：每个技能目录最多读这么多个技能。 |
| `loadedMaxRatio` | number | `0.1` | 已加载技能的总量上限（占模型窗口的比例）：每个会话已加载的技能正文合计（按 token 估）最多占这次所用模型窗口的多少，0.01 到 0.5，见「已加载技能的总量上限」 |
| `enabledSkills` | multiselect | `['*']` | 启用的技能：`*` 即全部技能，空列表一个都不启用；写名字的管所有同名的，写 alias（名字加短 hash）的只管那一个。可选项是现有的每条登记，值是 alias。可按会话设（平台档、平台类型档、群与会话），只有 owner 能改 |
| `discoveryEnabled` | boolean | `true` | 在提示词里列出技能：在系统提示里列出这个会话能用的技能，每个一行名称与描述，只在模型看得见 load_skill 时列；关闭时已加载技能的正文也不再注入。 |

## 读目录与跟随变动

- 每次读注册表（服务、工具、清单、设置页）都先同步取一次 `skills:source` 的贡献：撤掉的来源它的技能当场不再出现，新出现的来源接上它的目录、排一次读。
- 每个技能目录先挂递归监听再读，变了只重读这一个目录（300 ms 内的变动并成一次）。挂不上监听的目录（不存在、系统不支持、句柄用完）每回合开始时比对一次快照（各技能文件夹名与它的 `SKILL.md` 的大小、修改时间），变了重读，同时再试一次挂监听。同一目录的读串行，读着时再触发只排一次尾随。
- 读目录本身失败时保留上一版的技能并告警；目录不存在算零个。`SKILL.md` 读不出、超过 `maxSkillBytes`、经链接指到技能文件夹外、frontmatter 缺 `name` 或 `description` 的跳过并告警。
- 每回合开始（`agent:turn:before`）：重取各来源的 `dirs()`，多出来的目录接上、少了的撤下；等这个会话看得见的目录读完，新出现的来源与目录在这一回合就有。
- 激活时已在的来源，它们的目录第一遍读完才登记贡献、钩子、服务与工具：对外时技能表已读好。
- 每个技能目录登记给[触及](plugin-reach.md)当给命令只读的根（`shareReadRoot`）：隔离档里命令读得到技能自带的脚本（插件包里的也是）、写不进；目录撤下时撤回，本插件停用时随激活由门面撤回。触及不在时不登记。
- 不依赖存储、不写任何文件。

同名规则见 [api-skills](../api/api-skills.md#同名规则)：模型、`/skills` 与设置页里看到的都是露出的名字，被压住的露出 alias，照样能加载。同一来源同一场所里同名的只收先读到的，其余跳过并告警。

## 注册工具

「使用技能」组（分组名 `skills`），都是 0 级、不确认：

| 工具 | 说明 |
|---|---|
| `list_skills` | 列出这个会话启用的技能（露出的名字、描述、来源与附属文件数），可按关键词模糊匹配名字与描述，支持 offset 翻页 |
| `load_skill` | 按露出的名字或 alias 激活技能（这个会话没启用的拒绝）；登记时声明 `direct`，工具多时也不被折进工具搜索：从下一次模型调用起，向该会话注入其 SKILL.md 正文（不含 frontmatter）与附属资源清单（需 `discoveryEnabled` 开启）；超过已加载技能的总量上限时卸下最久没用的、在返回里写明（`unloaded`），单个就超了的拒绝 |
| `skill_list_files` | 列出技能文件夹里所有附属文件（不含 SKILL.md）的相对路径，当场读 |
| `skill_read_file` | 读取技能下某附属文件的文本内容，真实路径落在技能文件夹外的拒；读的是这个会话已加载的技能时，算用过它 |

写技能的工具在 [plugin-custom-skills](plugin-custom-skills.md) 的「技能编写」组里。

## 工作方式

1. Discovery：`discoveryEnabled` 开启时，通过 `agent:prompt` 贡献点（knowledge 锚位）向 system prompt 注入技能清单：一行说明加上这个会话能用的技能，每个一行「露出的名字：描述」，描述照技能写的原样，不设预算。能用的技能是会话看得见 `load_skill`（工具服务在、这个会话选的工具里有它：分组开着且没单独关，或单独开了）时它启用、看得见的技能（处处可见的与场所是这个会话的）；看不见、没有工具服务、一个都没启用或组装时没有会话时不注入。技能增删改在下一次组装生效
2. Activation：模型调用 `load_skill(name)`
3. Execution：`discoveryEnabled` 开启时，已激活技能的 SKILL.md 正文与附属资源清单（写技能文件夹的真实路径，`scripts/` 下的提示可用 `exec` 执行）经 `agent:prompt` 贡献注入该会话后续的模型调用，agent 按指令使用 scripts/references；关闭时不注入激活正文。只注入这个会话能用的技能（与清单同一判据）：加载之后在这个会话停用了它、或关了技能的工具分组、单独关了 `load_skill` 的不注入，再启用时照常

各会话已激活的技能按 alias 记在这次激活里：本插件重启（改它的配置）后，会话要重新激活技能。

## `/skills` 指令

各平台通用，出现在 `/help` 里，0 级、不确认，不排队（`immediate`）。指令服务不在时不登记。三种写法：

- `/skills`：列出这个会话能用的技能（与技能清单同一份）的露出的名字与描述，不加载任何技能；没有能用的技能时回一句说明，写明技能要在这个会话启用、模型还要看得见 `load_skill`。
- `/skills 名字`：给这个会话加载那个技能，回一句已加载，她之后的回复用得上。名字写露出的名字或 alias（`名字_hash`，被压住的那个也照样加载），只认上一种写法列出的那些（看得见、这个会话启用、会话看得见 `load_skill`）；认不出时回原因，并提示用 `/skills` 看能用的，不加载。加载与 `load_skill` 是同一份（记一次用过、登记正文贡献），上限也是同一条规则：指令不在模型调用里、没有窗口，加载时不按上限判、不卸别的，之后每次调用组装时按那次的窗口只放最近用过、放得下的几个（见下文「已加载技能的总量上限」）。
- `/skills 名字 后面的话`：加载那个技能，再把后面的话当这一轮的输入发出去：这条消息以后面的话为正文接着走触发判定、流量控制、交给 agent，效果等于这个人发了这句话、技能已经在上下文里。后面的话照敲的原样（参数类型 `raw`：引号、换行与 `-` 开头的词都不拆），这一轮的人、发言者、来源与平台不变，按点名她算（群里不点名敲的照样开口，禁言照样挡），聊天记录与时间线里记的也是这句话，指令不回话（规则见 [plugin-commands 的「接着走」](plugin-commands.md#接着走)）。认不出名字时同上回原因，后面的话不发出去。注入的指令（带 `ownerApproved` 的定时任务等）同样能这样写，接着走的那条仍是那条注入。

不排队是因为要接着走：排队的指令在会话的先后里定了位置、不再往下走。一轮在跑时敲的 `/skills 名字` 当场加载，在跑的那一轮下一次调用模型就带上它；带了后面的话的，那句话与别的话一样按会话「新消息进来的方式」叠进在跑的一轮或排着。

frontmatter 里的 `disable-model-invocation`、`user-invocable` 不认：技能经模型调 `load_skill` 或这个人敲 `/skills 名字` 加载，加载本身不给权限。

## 已加载技能的总量上限

每个会话已加载的技能按最近一次用过（加载，或经 `skill_read_file` 读它的附属文件）的先后记着。注入的激活块合计（按 api-llm 的 `estimateTextTokens` 估）不超过这次调用的模型窗口（提示词视图与工具调用上下文的 `contextWindow`）乘 `loadedMaxRatio`：

- `load_skill`：单个技能的激活块就超过上限的不加载，回错误、说明可以把细节拆进 `references/`；加上之后合计超了，从最久没用的起卸，卸到不超为止，返回的 `unloaded` 与说明里写明卸了哪几个。调用方没给窗口时（不在模型回合里）不按上限判，`/skills 名字` 同此。
- 只算这个会话此刻能用的：停用了的不注入、不占上限，`load_skill` 也不卸它，再启用时照常。
- 注入时：按那次调用的窗口，从最近用过的往前数，只放合计不超过上限的那几个；换了窗口更小的模型时由这一道限住。组装方没给窗口时都注入。
- `/clear` 与删除会话（`memory:clear`，不带类型或类型含 `context`）清空这个会话的记录，清全部会话时清空全部。

## 技能的设置页

WebUI 设置里的「技能」一节（`key: 'skills'`，位置 `settings`）：一张表列全部登记（露出的名字、描述、来源、附属文件数），行键是技能文件夹的真实路径；选中一行在详情里看它的属性（名称、只指它的写法即 alias、描述、许可证、来源、场所、位置与附属文件，空的不列；位置是技能文件夹的真实路径）与 SKILL.md 正文。行动作「删除」（确认框）只出现在来源给了 `remove` 的行上，交给来源删整个技能文件夹，删完当场重读它所在的目录；技能不存在、来源没给删除或来源删不掉时回错误，原因显示给 owner。行动作「提升到全局」只出现在限场所、来源给了 `promote` 的行上，交给来源挪成处处可见的，挪完当场重读这个来源的各个目录，这一行换成处处可见的；提升之后 alias 变了，按旧 alias 写的启用不再指它。不能提升或来源挪不动时回错误。登记有变（读完一个目录、来源或目录增减）时页面重取。

## 配置校验

数字字符串上限按数值解析，其余错误类型回落默认值并告警。
