# plugin-tool-search — 工具搜索层

**包名**：`@aalis/plugin-tool-search`  
**源码**：`packages/plugin-tool-search/src/index.ts`

## 概述

当本轮请求携带的工具数超过 `maxDirectTools` 时，默认保留固定的搜索、调用入口和直出工具。模型用 `search_tools` 取得参数说明，再经 `dispatch_tool` 调用。新发现的定义随搜索结果追加到对话末尾。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-tool-search',
  uses: {
    tools: optional(tools),
    contributions: optional(contributions),
    hooks,
    logger,
    config,
  },
  apply(caps) { /* 见源码 */ },
});
```

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `enabled` | boolean | `true` | 启用工具搜索层：关闭后所有工具将直接发送给模型，不经过搜索层 |
| `showToolNames` | boolean | `true` | 展示可用能力目录：开启后在 search_tools 的说明里列出本轮可用的能力目录，用前仍要搜索；关闭后模型要先搜索才能发现工具。 |
| `maxDirectTools` | number | `5` | 直传阈值：当注册的工具总数不超过此值时，跳过搜索层，直接将全部工具发送给模型 |
| `maxSearchResults` | 非负整数 | `5` | 宿主设置的单次搜索硬上限，模型的 `limit` 只能缩小它；0 表示不另设。不论怎么设，一次都不超过 `maxDiscoveredKeep` 个 |
| `alwaysDirectTools` | multiselect | `[]` | 直出工具名单：即使启用工具搜索层，也始终直接暴露这些工具的完整定义。填写工具名，如 web_search。 |
| `stableDispatch` | boolean | `true` | 搜索结果在对话末尾提供工具定义。关闭后，后续请求直接携带已发现工具的定义。 |
| `maxDiscoveredKeep` | number | `20` | 已发现工具队列上限：已发现的工具最多记住几个，留最近给出或调用过的，0 为不限。 |

## 工作原理

通过 `agent:llm:before` 中间件整体替换 `data.tools`（每轮迭代都会重新计算，结果与其它 handler 的顺序无关）：

1. **检查阈值**：如果本轮请求中的工具数（不含搜索与调用入口）≤ `maxDirectTools`，跳过搜索层，原样传递所有工具
2. **应用直出名单**：`alwaysDirectTools` 中的工具与登记时声明了 `direct` 的工具（见 [api-tools](../api/api-tools.md#registeredtool-结构)）只要出现在本轮工具列表里，就保留完整定义；名单中未注册或当前不可用的工具名会记录一次警告日志
3. **替换工具列表**：默认保留 `search_tools`、`dispatch_tool` 与直出工具。关闭 `stableDispatch` 时保留搜索、直出和已发现工具
4. **追踪已发现工具**：`search_tools` 给出的与实际调用过的工具，当即记进会话级的已发现工具集（进程内存，按最近给出或调用的保留最多 `maxDiscoveredKeep` 个，上下文裁剪后仍保留；上限防止长会话里已发现工具无限增多，使搜索层失去精简工具列表的作用）。每次请求前再从消息历史中认一遍，补上集里还没有的（重启之后集是空的），排在旧的一端，不改已经记下的先后
5. **能力目录（`showToolNames`）**：在 `search_tools` 描述中概括本轮已过滤的工具。目录优先使用工具分组的名称和说明，每组最多展示 3 个工具名示例及总数；没有可用分组元数据时用工具的短摘要。目录最多 3200 字符，超出时提示用空查询分页。目录不含参数定义，调用前仍须搜索。

另注册 `memory:clear` 中间件：清理类型为空或包含 `context` 时，清空对应会话（scope 为 `all` 时清空全部）的已发现工具集，其它类型的清理不动它。已发现的工具也是会话状态（`checkpoint:state`，见 [plugin-checkpoint](./plugin-checkpoint.md#会话状态)），回滚对话时换成那一轮开始时的。

示例：

```yaml
plugins:
  "@aalis/plugin-tool-search":
    enabled: true
    showToolNames: true
    maxDirectTools: 5
    maxSearchResults: 10
    alwaysDirectTools:
      - web_search
```

### `search_tools` 工具

登记时声明 `lookup`（见 [api-tools](../api/api-tools.md#registeredtool-结构)）：它只为找工具、本身不做事，工作台会把查找记录收进回合的处理过程，展开可以查看。

参数：`{ query: string; limit?: number; offset?: number }`。`query` 为空字符串时匹配全部工具；有效的正数 `limit` 可缩小单次结果数，正小数至少取 1，超过正的 `maxSearchResults` 时按宿主上限截断。无效、非有限或非正的 `limit` 使用宿主默认值；`maxSearchResults: 0` 时只按 `maxDiscoveredKeep` 收住：给得比记得住的多，前面的当即被后面的挤掉。`offset` 用于翻页。结果放不进单条工具结果的上限（见 [api-tools](../api/api-tools.md) 的 `resultMaxTokens`）时少给几个，至少给一个，没给的不算已发现，照 `hint` 写的 `offset` 接着取。

按空白切分关键词，不区分大小写。搜索只考虑调用时这个会话选的工具（分组与单个工具的开关，见 [api-tools](../api/api-tools.md#会话选的工具)）与启用分组的说明；每个关键词取命中的最具体一档：精确工具名、工具名前缀、名称包含、工具自己的描述、所在分组的名字与说明（分组说明是同组工具共用的，排在工具自己的描述之后），整条按各关键词得分之和排序，多命中一个关键词的排前面，同分保留工具表里的次序。返回 JSON：`found`（匹配总数）、`hint`、`tools`（含 name、description、parameters 完整定义）与同组其它工具名 `related`；`hint` 排在工具前面，一个工具自己就超过单条结果的上限、尾部被截掉时照样看得到；还有下一页时 `hint` 开头写还有几个没给、下一页的 `offset`，`offset` 超出匹配数时照实说。返回的工具给出时就记入已发现集，不靠从结果里再认，结果的尾部被截掉也一样。默认模式下，重复搜索只列出已知工具的名称和说明，精确搜索工具名可以重新取得参数定义。调用时仍按真实工具检查会话权限与审批。分组目录与搜索均不能让没选上的工具变成可调用工具。
