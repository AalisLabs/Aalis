# util-yaml（解析别人写的 YAML）

> 这是一个 **util 包**：零服务、不进 DI 容器。在 `package.json` 里依赖它，然后直接 `import` 使用。util 包的统一约定见 [清单元数据 → util 关键词](../concepts/manifest-metadata.md)。

## 概述

`@aalis/util-yaml` 解析可能是别人写的 YAML：技能的 `SKILL.md` 与子代理类型的文件头、用户工具的 `tool.yaml`。这样的文件写得长、套得深或引用叠着引用时，解析会把整个进程占住几十秒到几分钟，本包把它们拦在解析之前；写坏的写明在哪。只处理文字，不读文件。

源码 `packages/util-yaml/src/index.ts`。消费者：技能的契约（api-skills）、用户技能（plugin-custom-skills）、用户工具（plugin-custom-tools）、子代理的类型（plugin-subagent）。宿主的配置文件由 owner 自己写，不经本包。

## 导出 API

| 导出 | 说明 |
|---|---|
| `MAX_YAML_CHARS` | 8192：文件里交给 YAML 解析的一段至多多少个字符。解析的耗时随键数平方涨、又占着整个进程，解析别人写的文件之前先按它拦 |
| `parseYaml(text)` | 解析别人写的 YAML，写坏的抛错，写明第一处错误在这一段的第几行第几列与那一行出错处附近的原文。只收映射、列表与单个值，嵌套至多 32 层（同一行里连写的 `-`、`?`、`:` 也数在内）；写了锚点（`&`）、引用（`*`）、标签（`!`）或 `%` 指令的抛错：引用叠着引用的，几百个字符就能把进程占住几分钟。引号里、块文字里的不算 |
| `splitFrontmatter(text)` | 拆开带 frontmatter 的文本：第一行是 `---`、往下另有一行 `---` 时，交回 `{ head, header, body }`。`head` 保留分隔线之间的原文和末尾换行。`header` 包含两行分隔线，不含最后的 `\n`。`body` 去掉开头的空行；没有文件头、文件头超过 `MAX_YAML_CHARS` 时为 `undefined` |
