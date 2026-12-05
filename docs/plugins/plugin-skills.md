# plugin-skills — AI 技能库系统

**包名**: `@aalis/plugin-skills`  
**源码**: `packages/plugin-skills/src/index.ts`

## 概述

Agent Skills 技能系统，兼容 Anthropic Agent Skills 标准。每个技能是一个文件夹，含必需的 `SKILL.md`（YAML frontmatter 加 Markdown 正文）与可选的 `scripts/`、`references/`、`assets/` 目录。技能按渐进披露分三阶段进入上下文：Discovery、Activation、Execution。启用哪些技能是可按会话覆盖的字段 `enabledSkills`（[api-session-settings](../api/api-session-settings.md)），三个阶段与 `/skills` 指令都按调用所在的会话取。会话设置是必需依赖：它不在时本插件不运行，不会只取插件配置里的值、让会话里收窄掉的技能照样能用。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-skills',
  apply(caps) { /* 见源码 */ },
  uses: {
    tools: optional(tools),
    commands: optional(commands),
    webui: optional(webuiServer),
    storage,
    reach: optional(reach),
    sessionFields,
    document: optional(ownHostConfig),
    contributions,
    hooks,
    logger,
    config,
    provide,
  },
});
```

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `maxSkillBytes` | number | `200000` | 单 skill 最大字节数：SKILL.md 单文件最大字节数，避免一次加载过大内容污染上下文。 |
| `maxSkills` | number | `200` | 技能数量上限：扫描时最多加载的 skill 数量。 |
| `loadedMaxRatio` | number | `0.1` | 已加载技能的总量上限（占模型窗口的比例）：每个会话已加载的技能正文合计（按 token 估）最多占这次所用模型窗口的多少，0.01 到 0.5，见「已加载技能的总量上限」 |
| `enabledSkills` | multiselect | `['*']` | 启用的技能：`*` 即全部技能，空列表一个都不启用；可选项是现有的技能。可按会话设（平台档、平台类型档、群与会话），只有 owner 能改 |
| `discoveryEnabled` | boolean | `true` | 在提示词里列出技能：在系统提示里列出这个会话能用的技能，每个一行名称与描述，只在模型看得见 load_skill 时列；关闭时已加载技能的正文也不再注入。 |

## 注册工具

| 工具 | 说明 |
|---|---|
| `list_skills` | 列出可用技能（只列这个会话启用的），可按关键词模糊匹配 name/description，支持 offset 翻页 |
| `load_skill` | 激活指定技能（这个会话没启用的拒绝）；登记时声明 `direct`，工具多时也不被折进工具搜索：从下一次模型调用起，向该会话注入其 SKILL.md 正文（不含 frontmatter）与附属资源清单（需 `discoveryEnabled` 开启）；超过已加载技能的总量上限时卸下最久没用的、在返回里写明（`unloaded`），单个就超了的拒绝；无会话上下文时直接在工具结果中返回正文与资源清单 |
| `skill_create` | 创建技能（在技能目录下生成 `<name>/SKILL.md`，目录名经字符清洗；可一次性写入附属文件） |
| `skill_update` | 更新已有技能的 description / body / license / frontmatter / files。`frontmatter` 里传的 `name` 会被忽略：技能名在创建时钉死（技能目录名就是由它清洗而来），改名请重建技能 |
| `skill_delete` | 删除技能（连同整个文件夹） |
| `skill_add_file` | 为指定技能写入一个附属文件，同名覆盖 |
| `skill_remove_file` | 删除技能下的一个附属文件（不能是 SKILL.md） |
| `skill_list_files` | 列出技能目录下所有附属文件的相对路径 |
| `skill_read_file` | 读取技能下某附属文件的文本内容；读的是这个会话已加载的技能时，算用过它 |
| `skill_rescan` | 重新扫描技能目录 |

写入与删除的五个（`skill_create`、`skill_update`、`skill_delete`、`skill_add_file`、`skill_remove_file`）只有 owner、不确认，写之前按技能目录的真实路径交[触及](plugin-reach.md)的判定（删除整个技能按整个换掉判）：技能目录在本插件内容目录 `self:/skills/` 里，整个内容目录是落点（触及的受保护的落点默认含 `self:/`），全权档放行，其余档要问，关闭档拒；不存在的技能不交判定。触及不在时这五个工具不可用。其余五个 0 级、不确认。

## 工作方式

1. Discovery：`discoveryEnabled` 开启时，通过 `agent:prompt` 贡献点（knowledge 锚位）向 system prompt 注入技能清单：一行说明加上这个会话能用的技能，每个一行「名称：描述」，描述照技能写的原样，不设预算。能用的技能是会话看得见 `load_skill`（工具服务在、这个会话启用的工具分组里有它）时它启用的技能；看不见、没有工具服务、一个都没启用或组装时没有会话时不注入。技能增删改在下一次组装生效
2. Activation：模型调用 `load_skill(name)`，或别的插件调技能服务的 `loadSkillForSession(sessionId, name)`
3. Execution：`discoveryEnabled` 开启时，已激活技能的 SKILL.md 正文与附属资源清单（写技能目录的真实路径，`scripts/` 下的提示可用 `exec` 执行）经 `agent:prompt` 贡献注入该会话后续的模型调用，agent 按指令使用 scripts/references；关闭时不注入激活正文。只注入这个会话能用的技能（与清单同一判据）：加载之后在这个会话停用了它、或关了技能的工具分组的不注入，再启用时照常

`storage` 是必需依赖：有存储在场本插件才激活；选中的存储要能把存储地址解析成本机路径（`resolveLocalPath`），不能的一个技能也载入不了（逐个记警告）。初始化里扫完技能目录才发布服务、挂钩子、登记工具与贡献；选中的存储换成另一家时在新的一家上重挂监听并重扫。技能目录登记给[触及](plugin-reach.md)当给命令只读的根（`shareReadRoot`）：隔离档里命令读得到技能自带的脚本、写不进；换存储时撤回、在新的一家上重新登记；存储给不出本机路径时记一条警告、不登记。各会话已激活的技能记在这次激活里：本插件重启（改它的配置，或没有别的存储可用时存储提供者重启、改配置）后，会话要重新激活技能。

## `/skills` 指令

各平台通用，出现在 `/help` 里，0 级、不确认，不带参数。列出这个会话能用的技能（与技能清单同一份）的名称与描述，不加载任何技能；没有能用的技能时回一句说明，写明技能要在这个会话启用、模型还要看得见 `load_skill`。指令服务不在时不登记。frontmatter 里的 `disable-model-invocation`、`user-invocable` 不认：技能只经模型调 `load_skill` 加载，加载本身不给权限。

## 已加载技能的总量上限

每个会话已加载的技能按最近一次用过（加载，或经 `skill_read_file` 读它的附属文件）的先后记着。注入的激活块合计（按 api-llm 的 `estimateTextTokens` 估）不超过这次调用的模型窗口（提示词视图与工具调用上下文的 `contextWindow`）乘 `loadedMaxRatio`：

- `load_skill`：单个技能的激活块就超过上限的不加载，回错误、说明可以把细节拆进 `references/`；加上之后合计超了，从最久没用的起卸，卸到不超为止，返回的 `unloaded` 与说明里写明卸了哪几个。调用方没给窗口时（不在模型回合里）不按上限判。
- 只算这个会话此刻能用的：停用了的不注入、不占上限，`load_skill` 也不卸它，再启用时照常。
- 注入时：按那次调用的窗口，从最近用过的往前数，只放合计不超过上限的那几个。经 `loadSkillForSession` 加载的不看窗口、不卸别的，由注入时这一道限住；换了窗口更小的模型时同样。组装方没给窗口时都注入。
- `/clear` 与删除会话（`memory:clear`，不带类型或类型含 `context`）清空这个会话的记录，清全部会话时清空全部。

## 技能的设置页

WebUI 设置里的「技能」一节（`key: 'skills'`，位置 `settings`）：一张技能表（名称、描述、附属文件数），选中一个在详情里看它的属性（名称、描述、许可证、位置与附属文件，空的不列；位置是技能目录的真实路径）与 SKILL.md 正文。行动作「删除」（确认框）删掉整个技能目录；技能不存在或目录删不掉时回错误，原因显示给 owner。经工具或服务增删改技能、重扫目录后页面重取；手改技能目录靠打开时取一次与手动刷新。

## 配置校验

数字字符串上限按数值解析，其余错误类型回落默认值并告警。
