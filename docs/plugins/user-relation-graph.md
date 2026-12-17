# 关系图 · 字段含义速查

> 关系图（plugin-user-relation 的数据，插件详情里的「人物关系图」与「关系图原始数据」两页显示）所用字段与
> 中文术语对照。命令 `/relation compress | maintain` 触发的压缩 / 体检
> 也使用同一套语义。

## 三类节点

| kind   | 中文 | 「人物关系图」页的分类色 | 来源 |
|--------|------|------------------|------|
| person | 人物 | 第 1 色 | observePerson（按 platform+userId upsert） |
| event  | 事件 | 第 2 色 | LLM 提取的对话事件 |
| entity | 物（topic/place/thing/work） | 第 3 色 | LLM 提取的"被讨论的客体" |

## 六类边

| kind            | 中文     | 示例语义 |
|-----------------|----------|----------|
| `person-event`  | 人 → 事件 | 角色 `role` 见下 |
| `person-entity` | 人 → 物   | 角色 `role` 见下 |
| `person-person` | 人 → 人   | 关系 `relation` 见下 |
| `event-event`   | 事件 → 事件 | 因果 / 时间相邻 / 同主题 |
| `event-entity`  | 事件 → 物   | 事件涉及到某物 |
| `entity-entity` | 物 → 物    | part-of / alias / 层级 / 侧向父等 |

### `role` 字段（仅人 → 事件 / 人 → 物）

人 → 事件：

| token        | 中文     |
|--------------|----------|
| `initiator`  | 发起者 / 提起话题者 |
| `participant`| 主要参与者 |
| `witness`    | 旁观者 |
| `target`     | 被指向 / 被评价 |
| `reporter`   | 转述 / 报告者（未亲历） |

人 → 物：

| token        | 中文 |
|--------------|------|
| `enthusiast` | 深度行为性卷入（≠ 单句"喜欢"） |
| `participant`| 参与 / 使用 |
| `owner`      | 拥有 |
| `creator`    | 创作者 |
| `critic`     | **行为性**批评（写评测 / 公开对抗） |
| `visitor`    | 到访（适用于 place） |
| `mentioned`  | 仅被提及，态度不明（搭配 `sentiment`） |

> 单句态度声明（"我喜欢 X"）不在关系图记录，归 plugin-user-profile 画像层。

### `relation` 字段（仅人 → 人）

人 → 人边默认有向（`directed` 缺省为 `true`，按单向声明记录），高低位（如师徒）由下文的 `hierarchy` 表达。

| token            | 中文 |
|------------------|------|
| `friend`         | 朋友 |
| `cp`             | CP   |
| `rival`          | 对手 |
| `mentor`         | 师徒 |
| `colleague`      | 同事 |
| `familiar`       | 熟人 |
| `antagonist`     | 敌对 |
| `admirer`        | 仰慕者 |

`relation` 只做大小写与空白规整（去首尾空白、转小写、空白换成下划线），模型自创的词原样保存，不归并成上表的词。人物之间没有别名：提取时规整后是 `is-alias-of`、`alt-account-of` 的不落库。

### `sentiment` 字段（可附加在任意角色边上）

`positive` 积极 · `negative` 消极 · `neutral` 中性 · `mixed` 复杂。

### `hierarchy` 字段（仅人 → 人，与 `directed` 正交）

| token         | 中文 |
|---------------|------|
| `superior`    | from 视角下高位（老板 / 师父 / 长辈） |
| `peer`        | 明确平级 |
| `subordinate` | 低位 |
| `unknown`     | 未知（默认） |

## 三个数值指标

### 合并强度 `weight`（0~1）

事件与实体的初始权重为 0.5，按编号强化或同名复用时增加 0.3，最高为 1。
边的初始权重取决于角色或关系词，默认按 `prev + (1 - prev) × 0.1` 强化。

### 图重要性 `lastPageRank`

配置了任一上限时，手动压缩或提取后触发的自动淘汰会更新全图 PageRank。未计算过的节点留空。
个性化种子权重为人物 2、实体 1.5、事件 1。分数越高，节点在图中越重要。

### 边淘汰分

`有效权重 × max((PR_from + PR_to) / 2, 0.000001)`。
插件只用这个分数排列淘汰顺序，分数越低越先删除。连接重要节点的边即使权重较低，也能因端点的排名而多保留一段时间。
节点详情的关联边列出另一端的编号与名称、关系、权重、最近强化时间和证据预览，不显示淘汰分。

## 压缩与孤儿清理

`/relation compress` 与 `/relation maintain` 的压缩步骤先看人物、事件、实体和边的上限。四项均为 0 时，插件只执行第 1 步，不更新 PageRank。配置了任一上限时，插件按配置回写衰减权重，并执行下列步骤。

1. **孤儿清理**。插件先删端点缺失的悬空边，再删没有存活边引用的人物、事件和实体。压缩回执计入删掉的悬空边。
2. **节点淘汰**。插件只对满足 `count >= ceil(quota * (1 + hysteresisPct))` 的限额类别执行淘汰。
   人物按距上次提及的时间、提及次数与 PageRank 计分。事件和实体按距上次强化或调整的时间、有效权重、PageRank 与证据条数计分，裸事件另加偏移。
   节点按分数降序删除，目标数量为 `floor(quota × targetPct)`。完整公式见[淘汰评分函数](./user-relation.md#评分函数)。
3. **边淘汰**。边数达到触发线时，插件按边淘汰分从低到高删除。
4. 配额淘汰删除记录后，插件再次清理孤儿。插件写回 PageRank 和社群标签，压缩回执统计实际删除的节点和边。
