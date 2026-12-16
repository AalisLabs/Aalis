# plugin-custom-skills — 用户技能

**包名**: `@aalis/plugin-custom-skills`  
**源码**: `packages/plugin-custom-skills/src/index.ts`

## 概述

用户写的技能的文件来源，带写技能的工具。技能分两级：

- 全局：本插件的内容目录 `self:/custom-skills/`（数据目录的 `self/custom-skills`），处处可见；激活时建出。
- 项目：每个登记了目录的项目工作区里的 `<root>/.aalis/skills`，只在场所是这个项目的会话里可见；不预先建，写技能时随之建出。

两级都经贡献点 `skills:source` 交给技能注册表（[api-skills](../api/api-skills.md)、[plugin-skills](plugin-skills.md)）：`dirs()` 每次按会话管理的项目工作区列表现算，声明让位（与插件带的技能同名时插件带的露出原名），给删除（设置页的「删除」交到这里，删整个技能文件夹）与提升（设置页的「提升到全局」交到这里：只认项目里的，全局或任何项目已有同名的报错、不挪，同 `skill_promote`）。这两样是 owner 在设置页上亲手点的，不经触及判定，删与挪限在技能所在那一级的目录之下。注册表负责发现技能、监听目录与注入提示。工具在确认通过后与设置页的删除、提升一起排队。轮到操作已有技能时，插件若发现技能文件不存在、文件头无效或名称与登记不符，就拒绝操作。`skill_update` 读取当前的 `SKILL.md`，保留没有指定的字段与正文，包括空数组和 `null`。新建和更新在写正文之前核对附属文件目标，遇到目录冲突不写入。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-custom-skills',
  subsystem: 'skills',
  uses: {
    contributions,
    skills,
    storage,
    reach,
    tools: optional(tools),
    sessionManager: optional(sessionManager),
  },
  apply(caps) { /* 见源码 */ },
});
```

会话管理不在时只有全局一级。工具服务不在时不登记工具，技能照样交给注册表。没有配置项。

## 注册工具

「技能编写」组（分组名 `skill-authoring`），六个工具都是 owner 门槛、没有范围内门槛、不声明确认，声明 `touches: ['local:write']`：

| 工具 | 说明 |
|---|---|
| `skill_create` | 新建技能：会话的场所是登记了目录的项目工作区时落这个项目的 `.aalis/skills`，别的落全局；文件夹名由名字清洗而来（只留字母、数字、`-`、`_` 与中文）。`name`、`description` 必填，可带 `body`、`license`、`frontmatter` 与附属文件 `files`；SKILL.md 已在时报错不覆盖 |
| `skill_update` | 改技能的 description、body、license、frontmatter（新值压过旧值），写入或覆盖附属文件；`frontmatter` 里的 `name` 不认：名字钉死，文件夹名由它而来，改名请重建 |
| `skill_delete` | 删除技能，连同整个文件夹 |
| `skill_add_file` | 写入一个附属文件，同名覆盖 |
| `skill_remove_file` | 删除一个附属文件（不能是 SKILL.md）；文件不在时回 `ok: false` |
| `skill_promote` | 把当前项目里的技能挪到全局，所有会话都能用；已在全局的报错 |

- 找目标：改、删、加删文件、提升按名字（露出的名字或 alias）在这个会话看得见的技能里找，只认本插件交的；找到的是别的来源的回「技能 X 来自 &lt;来源&gt;，只读」。
- 撞名：新建与提升落下之后会与某个会话里看得见的同名技能撞上就报错、不写。落全局的，任何一条同名登记都算（插件带的、全局的、任何项目的）；落项目的，处处可见的与这个项目的算，别的项目的不算。提升时它自己不算。别名在全部场所保留，原名和别名双向查重。已写入、尚未登记的技能同样参加查重。
- 大小：SKILL.md 与每个附属文件写之前按注册表的 `maxSkillBytes` 先拒超大的。附属文件的相对路径不能是绝对路径、不能含 `..`、不能是 SKILL.md。
- 判定：写之前经 api-storage 的 `localCall` 把要碰的路径一起交[触及](plugin-reach.md)判定，过了经本机文件视图写。新建、修改与加文件按每个要写的文件各交一项写；删除技能、删附属文件按那个文件夹或文件交一项整个换掉；提升按源文件夹与全局的目标文件夹各交一项整个换掉。全局一级在 `self:/` 下、项目一级在 `.aalis/` 下，都在触及的只有写要批的路径里：全机档放行，其余档要 owner 确认，关闭档（没有本地效果）拒。不存在的技能不交判定。
- 每次写入成功都更新来源版本。下一回合开始时，注册表重读有变动的可见目录，正文与附属资源清单一起生效。
- 写入前检查合并后的名称与描述。附属文件的路径和内容都要写成字符串，空内容写空串。路径按原名写入和删除，保留首尾空格，用 `/` 分段，拒绝反斜杠、空字符、空段和 `.` 段。同批路径忽略大小写后重复、同时指文件和目录或以 `SKILL.md` 为首段时，整笔拒绝。删除附属文件时拒绝目录。
- 提升经本机文件视图的 `move`（同一文件系统里改名）：全局目录与项目不在同一卷时失败，回原因。
