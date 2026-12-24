# api-memory — 对话历史与元数据存储契约

**包名**：`@aalis/api-memory`  
**源码**：`packages/api-memory/src/index.ts`  
**实现**：`@aalis/plugin-memory-inmemory`, `@aalis/plugin-memory-sqlite`, `@aalis/plugin-memory-mongodb`, `@aalis/plugin-memory-files`

## 概述

`MemoryService` 是 Agent 的「长期记忆」——保存每轮 Message、按 sessionId 检索历史、提供结构化元数据 K/V 存储。可以同时装载多个实现，但每个消费方的 `memory` 只选中一家；语义检索由 `plugin-memory-vector` 经 vectorstore 另行提供，不是 `MemoryService` 的实现。描述符 `memory` 不给 bind，业务层就是 `MemoryService` 形状的活句柄（`caps.memory.use`），选择、缺席与固定同一家的规则见 [选择层与业务层](../core/context.md#选择层与业务层)。

## 核心方法

```ts
interface MemoryService {
  saveMessage(sessionId: string, message: Message): Promise<void>;
  getHistory(sessionId: string, limit?: number): Promise<Message[]>;
  clearSession(sessionId: string): Promise<void>;
  archiveSpan(sessionId: string, span: { count: number; keep: readonly number[] }, verify?: (selected: readonly Message[]) => void): Promise<number>;
  restoreArchived(sessionId: string, span: { after: number; at: readonly number[] }): Promise<number>;
  clearAll(): Promise<void>;
  getFullHistory(sessionId: string, limit?: number): Promise<Message[]>;
  countHistory(sessionId: string): Promise<number>;
  getMessagesBySessionRange(sessionId: string, fromTs: number, toTs: number): Promise<Message[]>;
  getRecentMessagesAcrossSessions(query: RecentMessagesAcrossSessionsQuery): Promise<RecentMessageRecord[]>;
  searchMessages(query: MessageSearchQuery): Promise<RecentMessageRecord[]>;

  saveMetadata(namespace: string, key: string, data: Record<string, unknown>): Promise<void>;
  getMetadata(namespace: string, key: string): Promise<Record<string, unknown> | undefined>;
  listMetadata(namespace: string): Promise<MetadataEntry[]>;
  listMetadataKeys(namespace: string): Promise<string[]>;
  deleteMetadata(namespace: string, key: string): Promise<void>;
  commitMetadata(ops: readonly MetadataOp[]): Promise<void>;

  updateMessageContent(sessionId: string, oldText: string, newText: string, recentLimit?: number): Promise<number>;
  replaceMessageAt(sessionId: string, timestamp: number, content: string, metadata: Record<string, unknown>): Promise<number>;
  deleteMessagesByTimestamps(sessionId: string, timestamps: number[]): Promise<number>;

  // 拷贝：把一家的全部内容读出来、写进另一家
  listSessions(): Promise<string[]>;
  readEntries(sessionId: string, page: { after?: number; limit: number }): Promise<HistoryEntry[]>;
  appendEntries(sessionId: string, entries: readonly HistoryEntry[]): Promise<void>;
  listMetadataNamespaces(): Promise<string[]>;
}

interface HistoryEntry { message: Message; archived: boolean }
interface MessageSearchQuery {
  sessionIds: readonly string[];
  text?: string;
  roles?: ReadonlyArray<Message['role']>;
  speaker?: string;
  sinceTs?: number;
  untilTs?: number;
  accept?: (message: Message) => boolean;
  limit: number;
}
type MetadataOp =
  | { op: 'put'; namespace: string; key: string; data: Record<string, unknown>; updatedAt?: number }
  | { op: 'del'; namespace: string; key: string };
```

接口里的方法都要实现，消费方直接调用，不判方法在不在。

- **存的字段**（`saveMessage`）：四家存的与读回的一样，规则是导出的 `storedMessage(message)`，四家写入前都经它（自写后端也要经它）：
  - 只存 `role`、`kind`、`content`、`reasoningContent`、`toolCalls`、`toolCallId`、`name`、`timestamp`、`metadata`、`segments`；别的字段（`images`、`audios`、`replay` 与不认识的）不存，调用方不能指望读回来。
  - `content` 没给时存 `null`；`timestamp` 没给时补写入时刻。其余字段为 `undefined` 或 `null` 时不存，读回时值为 `undefined`；空串、空数组、空对象照存。
  - 值按 JSON 存：嵌套里值为 `undefined` 的键去掉、数组里的 `undefined` 成 `null`、`Date` 成 ISO 字符串、`NaN` 与 `Infinity` 成 `null`。
  - 字符串（含嵌套的值与对象的键）里落单的代理项（半个 UTF-16 字符）换成 U+FFFD；成对的（如 emoji）照存。
  - `updateMessageContent` 按字面替换，匹配串为空时在首尾和 Unicode 码点之间插入，不拆开代理对。改写已有消息的 `replaceMessageAt`（正文与元数据）、`updateMessageContent`（要换的与换成的文字）照同一规则存。单个值的规则是导出的 `storedValue(value)`，交出的是拷贝，不可序列化的（循环引用、BigInt）抛错。
  - 元数据的 `data`（`saveMetadata`、`commitMetadata`）照 `storedValue` 的规则存，四家读回的一样；有不可序列化的值时抛错，`commitMetadata` 整批不生效。

- **带条数的读法**（`getHistory`、`getFullHistory` 的 `limit`，`getRecentMessagesAcrossSessions`、`searchMessages` 的 `query.limit`，`updateMessageContent` 的 `recentLimit`）一个规则：条数是非负整数或 `Infinity`（调用方保证），为 0 时返回空（`updateMessageContent` 一条都不改），为 `Infinity` 时返回全部（`getRecentMessagesAcrossSessions` 照样收窄到后端配置的上限）。
- **`getHistory`**：最近 `limit` 条活跃（未归档）对话消息，按时间升序（同毫秒按写入序）。条数只数对话消息：schema-message 的 `CONTROL_KINDS`（回合记录、压缩分隔线这类事件标记）不发给模型，不占条数。读出的是第 `limit + 1` 新的那条对话消息之后的全部活跃消息，夹在其间的标记一并带回；对话消息不超过 `limit` 条时是全部活跃消息。
- **`countHistory`**：活跃对话消息的条数，与 `getHistory` 按条数读同一口径（`getHistory(sessionId, Infinity)` 里不属于 `CONTROL_KINDS` 的条数）。
- **`getFullHistory`**：含已归档的完整历史，给界面画：最近 `limit` 条，事件标记也占条数。
- **`searchMessages`**：按字、按人、按时间搜消息，给了的几项都要对上；含归档的，不含事件标记，取最近 `limit` 条，按时间升序交回，同毫秒的先后每次一样（接着往前取的一方靠它不重不漏），同一会话里按写入序。只在 `sessionIds` 里搜（空数组时什么都搜不到），能搜哪些会话由调用方先定。没有索引，每次现扫一遍，这些会话里的记录越多越慢；SQLite 是同步的，扫的时候宿主停着。
  - `text`（不是空串，调用方保证）按字面找，只有英文字母不分大小写，找可见正文（`visibleText`）与工具调用的参数。整个落在发送者前缀（元数据的 `SenderLabel`）里的不算，不然搜一个人的名字时他说的每一句都算。参数存的是模型给的 JSON 串，按 `text` 写进 JSON 串的样子找：引号、反斜杠、换行转义过，非 ASCII 的字与 `&`、`<`、`>` 照写的与写成 `\uXXXX` 的都算（导出的 `inJson(text)` 给出这几种写法），不从一个转义序列的中间算起（`\nowner` 里没有 `now`）。导出的 `textFinder(text, skip?)` 交回头一处在哪。
  - `speaker` 只要这个账号的人说的：元数据的 `UserId` 是它，或发送者标签写着它（从别的平台往房间里说的，两者不同）；带来源的（`isPersonSpeech` 不认的）不是谁说的，不算。`roles` 只要这些角色的。`sinceTs`、`untilTs` 两头都含。
  - `accept` 是调用方另加的判断：对得上别的几项的再问它，不认的不占 `limit`。
  - 会话与时间之外的几项，各家后端都由导出的 `searchMatcher(query)` 定。经查询语言筛的后端先在库里粗筛，只许多给、不许漏，再逐条过它；要找的字写进别的引擎的正则时用导出的 `escapeRegExp(text)` 转义。
- **`archiveSpan`**：把最早的 `count` 条活跃消息（顺序与 `getHistory` 相同：时间，同毫秒按写入序）标为归档，其中 `keep` 列出的位置（这一段里从 0 数的下标）不归档、原样留在活跃历史里；返回归档条数。`count` 与 `keep` 按位置数，事件标记也占位置（与按条数读不同），即 `getHistory(sessionId, Infinity)` 里的位置。
  - `count` 与 `keep` 的元素都是非负整数（调用方保证），`count` 为 0 时什么都不归档；大于活跃条数时这一段就是全部活跃消息。`keep` 里落在这一段之外的下标不起作用，重复的下标与一个相同。
  - 位置按后端选中的活跃历史算。调用方依赖先前的快照时，传入同步的 `verify`。后端在写入前把选中的这一段交给它核对，包含 `keep` 的位置。核对抛错时后端不归档，原样抛出。之后追加的新消息在这一段之外，不受影响。
  - sqlite 与 inmemory 全成或全不成。mongodb 的 `updateMany` 可能只归档一部分。files 先追加归档文件，替换活跃文件失败时尝试截回追加前的长度。两步之间崩溃或截回失败时，两份文件可能都有同一条消息。
  - 归档的消息不再进 `getHistory`；`getFullHistory` 照样有，按原来的顺序（留下的与归档的照时间交错）。
- **`restoreArchived`**：取消归档，归档的消息里时间戳晚于 `after` 的（`-Infinity` 时是全部）与时间戳在 `at` 里的恢复成活跃，返回恢复的条数。恢复的照原来的次序排回活跃历史，完整历史不变。回滚对话时用它撤掉回滚到的那一刻之后的压缩归档。sqlite 与 inmemory 全成或全不成；mongodb 可能只恢复一部分；files 先追加到活跃文件再从归档文件删掉，两步之间崩溃时两份文件可能都有同一条消息。
- **`replaceMessageAt`**：把指定会话里这个时间戳的消息（含归档的，归档与否不变）的正文与元数据换成给的，返回改到的条数。同一会话里经 message-archive 写下的各条时间戳各不相同，按它认得出是哪一条。
- **拷贝用的读写**：
  - `listSessions`：有消息（活跃或归档）的全部会话 id，次序不定；清掉的、消息删光的不列。
  - `readEntries`：按完整历史的次序（同 `getFullHistory`：时间，同毫秒按写入序）读一页，各带归档与否：时间戳晚于 `after` 的前 `limit` 条，最后一条所在那一毫秒的整组都带上（所以可能多于 `limit` 条）；`after` 不给时从头读。把一页最后一条的时间戳当 `after` 读下一页，读到空页为止，拼起来就是完整历史。`limit` 是正整数（调用方保证）。
  - `appendEntries`：按给的次序接在这个会话完整历史的末尾，归档与否照给的，消息照 `saveMessage` 的规则存，同毫秒的几条读回时就是给的先后。各条的时间戳按次序不降，且不早于这个会话里已有的（调用方保证）。一次调用的原子性按后端分档：sqlite 与 inmemory 全成或全不成；mongodb 是一次有序的 `insertMany`，files 先写归档文件再写活跃文件，都不是事务，中途出错时可能只写进了一部分。
  - `listMetadataNamespaces`：有元数据的全部命名空间，次序不定；删光的不列，后端自己记账用的（mongodb 的库归属记录）不算。
  - `commitMetadata` 的 `put` 给了 `updatedAt`（毫秒时间戳，非负整数，调用方保证）时照它记这一条的写入时间，不给时记此刻；`listMetadata` 读回的 `updatedAt` 四家都精确到毫秒。

## 消费方式

```ts
import { memory } from '@aalis/api-memory';
import { definePlugin } from '@aalis/core';

export default definePlugin({
  name: '@acme/plugin-example-memory',
  uses: { memory },
  apply({ memory }) {
    if (!memory.present) return;
    void memory.use.getHistory('session-1', 20);
  },
});
```

`readRecent(memory, sessionId, n)`：会话里最近 `n` 条消息，按时间升序，读含归档的历史（`getFullHistory`），另交回 `exhausted`：读回的不到 `n` 条（事件标记也占条数），没有更早的了。按条数往前翻、不够再加倍读的一方（`recentBefore`、`readSince`，给界面分页读历史的一方）都经它读。

`recentBefore(memory, sessionId, { before, limit, keep })`：会话里时间戳早于 `before` 的最近 `limit` 条 `keep`（类型守卫）认的消息，按时间升序；`before` 不给时不截。经 `readRecent` 读，头一次读 `2 × limit` 条，截完、筛完不够 `limit` 条且没读完时，读的条数加倍再读。读聊天记录当上下文的一方（触发判定的窗口、识图的前文）按当前这一条的 `recordedAt`（schema-message）截：它一到就记进了聊天记录，判定与识别期间之后到的话也已在历史里。

`readSince(memory, sessionId, { since, lead, keep })`：会话里从 `since` 这一刻起 `keep` 认的全部消息（`window`，时间戳不早于 `since`），连同 `since` 之前最近 `lead` 条 `keep` 认的（`lead`），都按时间升序。经 `readRecent` 读（含归档），头一次读 `2 × (lead + 1)` 条；读回的最早一条还不早于 `since`、或 `lead` 不够，又没读完时，读的条数加倍再读。按时间往后读的提取窗口经它读。

## 拷贝

```ts
function copyMemory(
  source: MemoryService,
  target: MemoryService,
  options: { logger: Pick<Logger, 'info'>; pageSize?: number },
): Promise<CopyMemoryResult>;

interface MemoryCounts { sessions: number; messages: number; archived: number; namespaces: number; metadata: number }
type CopyMemoryResult =
  | { copied: false; target: { sessions: number; namespaces: number } }
  | { copied: true; source: MemoryCounts; unreadable: number; mismatch?: { session: string } | { namespace: string } };
```

`copyMemory` 把 `source` 的全部内容（各会话的完整历史连同归档与否、各命名空间的元数据连同写入时间）拷到 `target`，只用 `MemoryService` 的方法，四家之间任意两家都用它。第一方的使用方是 plugin-commands 的 `/memory copy`。

1. `target` 要是空的（`listSessions` 与 `listMetadataNamespaces` 都为空）。不空就不拷，交回 `target` 里的会话数与命名空间数。
2. 数源：会话、消息、其中归档的、命名空间、元数据条数（读不出的也算）。
3. 拷：会话按完整历史的次序一页页读（`readEntries`）、一页页写（`appendEntries`），一页 `pageSize` 条（缺省 1000）；命名空间整个读出（`listMetadata`），一次 `commitMetadata` 写进，带原来的 `updatedAt`。读不出的元数据条目拷不了，计入 `unreadable`。
4. 比对：两边各读一遍，会话与命名空间按 id 排序逐个比：消息逐字段与归档与否，元数据的 `data` 与 `updatedAt`；值为 `undefined` 的字段与没有一样，`null` 与没有不一样。源这一边按存的规则（`storedMessage`、`storedValue`）规整后再比：源里以前写下的、不合规则的值（如 files 旧行里规则之外的字段）拷过去照规则存，不算不一样。不一样时 `mismatch` 点名第一处不一样的会话或命名空间。比对每个会话时记下源的总条数与最后一条记录。交回结果前再逐会话读取这两项，任一项变化都报不一致。拷贝不加锁，不能发现最后一次核对该会话之后的写入，也不能靠这两项发现只改动中间记录的操作。

途中每 10 秒经 `logger` 记一条进度（「拷贝记忆：数源 / 拷消息 / 拷元数据 / 比对，第几个……」）。中途出错（读写失败、提供者下线）时抛出，`target` 里已写进的留着。

## 跨会话取料的范围

读别的会话的东西（跨会话历史的被动注入与 `recent_messages`、搜原话的 `session_search_messages`、向量记忆的被动召回与 `memory_recall` 的命中、关系图的注入、工具与查看指令、读会话历史的工具、按消息 id 取消息）只有一条规则，在会话管理（[api-session-manager](./api-session-manager.md#对别的会话做事) 的 `canAccess`，消费方经 `accessOf` 按读调）：给出在不在范围内与被动的取法能不能取（同一棵会话树与同一个场所的在范围内）；「能读到的会话」（`readScope`）与「自动带进来的会话」（`passiveScope`）是 [plugin-session-manager](../plugins/plugin-session-manager.md#配置) 的按会话字段，各是一组「平台:类型」，缺省都是全部，只有 owner 能改。三种被动注入只取被动的取法能取的（同一棵会话树里的，与当前会话的「自动带进来的会话」勾了的；缺省全部，含别人的私聊与 owner 在网页、终端上的会话；关系图的注入按每个事件、实体与关系的证据记的来源会话判，见 [plugin-user-relation](../plugins/user-relation.md)）；`recent_messages`、`session_search_messages`、`memory_recall` 与关系图的工具由参数 `sessions` 写明搜哪些会话，不写按在范围内的，关系图的查看指令只取范围内的、全图只给 owner；点名的会话与读会话历史、按消息 id 取消息的工具一样，把判定交给权限守卫，按它定门槛。用不用某种取法各有按会话的开关：跨会话历史的被动注入是 [plugin-memory-history](../plugins/plugin-memory-history.md) 的 `injectEnabled`，向量记忆的跨会话召回是 [plugin-memory-vector](../plugins/plugin-memory-vector.md) 的 `crossSessionRecall`（关着只召回本会话树），关系图的注入是 [plugin-user-relation](../plugins/user-relation.md) 的 `agentInjection`，工具按工具分组。

这些开关与字段都标 `onInvalid: 'error'`：某一层填错的值原样交给插件，插件按最窄处理（开关按关着），不回落到更宽的层。后装的记忆插件按它自己的作者默认取，已经设好的收窄管不到它，要另外设。

## 压缩服务

```ts
import { compression } from '@aalis/api-memory';

interface CompressionService {
  compress(sessionId: string, request: { reason: 'manual' }): Promise<void>;
  compressAt(sessionId: string, platform?: string): number | undefined;   // 这个会话的自动压缩线（占窗口比例），0 时为 undefined
}
```

服务名 `compression`。压缩把切分点之前的活跃历史压成一份摘要（参考实现一次只压从最早起、摘要模型一次装得下的那些，其余等下一次），摘要模型挑出的原文原样留在活跃历史里、接在摘要之后，切分点之后到达的消息再接在它们后面，提供方是 [plugin-memory-summary](../plugins/plugin-memory-summary.md)。

- **`compress`**：`manual` 是 owner 手动，短对话也完整压一次。压成才落定；没压成时以原因拒绝（这个会话正在压缩、记忆或摘要模型不在、模型失败、期间被清空或历史被改动）。没有可压的对话（历史为空、只剩分隔标记）时什么都不做，照常落定。用量或会话条数到线的自动压缩由提供方在后台自己发起，不经这个方法。
- **`compressAt`**：与 api-agent 的 `token:usage` 里 `usageRatio` 同一口径，按会话取。实际的线还受裁剪预算（`tokenBudget`）限制（见下文「触发判定」的 `compressionLine`），界面的压缩线取实际的那条。`platform` 是入口平台：没有出生平台的会话按它选平台档。
- **进度**：经 schema-message 的事件 `session:step` 报，`kind` 为 `compress`，`status` 为 `start`、`done`、`error`，`text` 是给人看的那句。只在真的开始压时报：`start` 之后压成报 `done`、没压成报 `error`；什么都不做的与开始之前就失败的（记忆不在、读不出历史）不报。
- **使用方**：[plugin-session-server](../plugins/plugin-session-server.md) 的 `session/compress` 调它，功能位的「压缩」与用量条目的 `compressAt` 看它在不在。

### 触发判定

```ts
interface CompressionUsage {
  used: number;            // 这次调用的输入量，加上它的回复（token）
  contextWindow: number;   // 所用模型的上下文窗口（token）
  tokenBudget: number;     // 裁剪预算（token），照窗口算的整份
  compressible: number;    // 历史、工具结果与这次的回复占的 token，按硬裁剪之前的列表算：全量压缩能压掉的部分
  trimmed: boolean;        // 经过了硬裁剪：到了丢内容的地步
  historyMessages: number; // 会话历史的条数，只数对话消息（同 countHistory）
}
interface CompressionLines {
  compressAt?: number;     // 自动压缩线，占窗口比例；缺省或 0 不按用量判
  historyLimit?: number;   // 条数线；缺省或 0 不按条数判
}

function compressionLine(
  usage: Pick<CompressionUsage, 'contextWindow' | 'tokenBudget'>,
  compressAt: number | undefined,
): number;
function compressionDue(usage: CompressionUsage, lines: CompressionLines): boolean;
```

`compressionLine` 是用量一维的压缩线（token）：`compressAt` 为正时是 `min(compressAt × contextWindow, tokenBudget × 15 / 16)`：压缩在回合结束后做，留出的十六分之一让到线的那一轮放得下，压缩先于硬裁剪；`compressAt` 缺省或为 0 时取 `tokenBudget`，这时它只是上限、不是触发线（`compressionDue` 不按用量判）。

`compressionDue` 是判定是否该压缩的纯函数，两维任一到线即该压缩。

- **用量一维**：`compressAt` 为正时，用量到 `compressionLine` 且 `compressible` 至少是线的一半，或经过了硬裁剪（`trimmed`：到了丢内容的地步）且 `compressible` 至少是线的四分之一时该压缩；裁过之后用量没到线的（窗口填得比服务端实际的大），改为至少是用量的四分之一。对 `compressible` 的要求就是回差：压完 `compressible` 只剩挑中的原文（token 默认不超过这次新压的对话的一成）、这次没压进摘要的（一次只压最早一段时没装下的）与切分点之后的几条。都压进了时一般到不了四分之一，不会接着再触发（留下得多、很快又到线时，下一次压缩的输入大半就是它们，留下的随之变少）；没压进的还够触发时，之后的回合结束时接着触发，从最早的接着压，压到不够为止。人设、工具定义这些压不掉的部分再大也不会让它空转。`compressAt` 缺省或为 0 时这一维不判，经过了硬裁剪也一样。
- **条数一维**：`historyMessages`（只数对话消息）到 `historyLimit` 时该压缩。压完只剩挑中的原文、这次没压进的、切分点之后的几条与分隔标记，挑中的原文只留到它与其余对话消息合计不超过条数线的一半（向下取整）为止；都压进了时一般要再积累条数线的一半左右才会再到线。

没压成之后多久再试由调用方决定，不在这个函数里。

## 钩子与贡献点

经 declaration merging 注入 `@aalis/api-hooks` 的 `HookContextMap`（见 [api-hooks](./api-hooks.md)）与 `@aalis/api-contributions` 的 `ContributionPointMap`（见 [api-contributions](./api-contributions.md)）：

```ts
'memory:clear': {
  scope: 'session' | 'all';
  types?: string[];
  sessionId?: string;
  results: Array<{ source: string; type?: string; success: boolean; message: string | TextRef }>;
}

'memory:clear-type': ClearTypeContribution; // { id: string; label: string | TextRef }
```

`plugin-memory-summary` / `plugin-memory-vector` 等通过订阅此钩子统一参与「清空对话」操作。

清消息历史的发起方（第一方是 `/clear` 与会话管理删会话）经 agent 的 `AgentService.clearing`（[api-agent](./api-agent.md)）跑整条链：先停下并按住这些会话再清，期间到的输入清完再处理；直接跑这条链的，期间到的输入照常开轮、回了话又被清掉。会话留着的（不是删会话），外面再包一层网关的 `GatewayService.clearing`（[api-gateway](./api-gateway.md)）：还没轮到的宿主注入清成了放掉，没包的，清空之前的提醒之后仍为它开一轮。清空之后要连带做事的中间件在 `next()` 之后用 `historyCleared(data)` 判：这次清了消息历史（没指定类型或类型含 `context`），且结果里消息历史的各行（`type` 为 `context`）都清成了；消息历史没清成就不动。会话管理据此删掉被清空会话的子会话，子代理插件据此不再把清空之前派出的活的结果交来。`clearAll` 只清消息与归档、不清元数据：在元数据里存了数据的插件，要挂这个中间件按 `scope` 与 `types` 清理自己的命名空间。结果行的 `type` 是这一行所属的清理类型。处理某个清理类型的插件经贡献点 `memory:clear-type` 登记它（`id` 是类型名，即 `/clear -t` 的写法与结果行的 `type`；`label` 是显示名，可以是文字对象），并在各行标注它，成败都标：`/clear` 只认登记了的类型，帮助按登记表列出（同一类型几家登记时显示名取收集次序里第一家的），并据结果行判断显式指定的类型有没有处理者，不标注会被回执误报为「没有已启用的插件处理」。`context` 只标在清消息历史的那一行上，成败都标（`historyCleared` 按它判）；随消息历史一起清的别的数据不标。只在清理全部会话时清的数据（跨会话的，如用户档案、关系图），由处理它的插件在会话级清理、`types` 显式含它时自己推一行未清理的结果（`success: false`，写明是跨会话数据）；不带类型的会话级清理（含删除会话）不推。结果行的 `message` 给人看，要自己写明成败：`/clear` 每行原样列出，不按 `success` 另加标记。

整体清空自己的命名空间用 `clearMetadataNamespaces(mem, namespaces, logger)`，它在一次 `commitMetadata` 里删掉这些命名空间的全部条目，返回各命名空间删掉的键（与传入顺序相同）。`getMetadata` 读到读不出的条目（数据损坏、不是对象）时抛错，点名 namespace 与 key；`listMetadata` 会跳过这样的条目，按它枚举键删不掉这些条目；这个函数按只列键的 `listMetadataKeys` 列键，读不出的条目一并删除、计入返回的键，并经 `logger` 记一条 info 点名（`namespace/key`，超过 10 条只列前 10 条）。

## 记忆变更事件

动了已落库的消息、或把消息按原来的时间写进历史的一方发通知，事件经 declaration merging 注入 `@aalis/api-events` 的 `EventMap`：

```ts
'memory:messages-deleted':   [payload: { sessionId: string; timestamps: number[] }]
'memory:messages-rewritten': [payload: { sessionId: string; messages: Message[] }]
'memory:messages-inserted':  [payload: { sessionId: string; timestamps: number[] }]
'history:changed':           [payload: { sessionId: string }]
```

- `memory:messages-deleted`：某会话的若干消息被按时间戳删除（回滚），由动手的检查点发。
- `memory:messages-rewritten`：某会话已落库的消息正文被改写（`updateMessageContent`，或 `replaceMessageAt` 按时间戳换），由改写的一方在改写成功后发，`messages` 是改写后的整条（时间戳不变）。第一方的发出方有两个：message-archive 给她发出的网址图片与视频补上识图描述（见 [plugin-message-archive](../plugins/plugin-message-archive.md)），media 的 `update_image_description` 写回描述。message-archive 把一到就记的入站补成最终的样子不发它，发的是 `inbound:message:archived`。建派生索引的下游按会话与时间戳换掉旧条目：plugin-memory-vector 删掉旧条目，删到了才按改写后的正文重收录。
- `memory:messages-inserted`：消息按它原来的时间写进了某会话的历史，可能落在已有的各条之间，由写的一方写完后发，`timestamps` 是真写下的各条的时间戳，中途失败时只含已写下的。第一方的发出方有两个：检查点撤销范围回滚把删掉的消息放回时，message-archive 补记漏掉的入站时。按时间顺序读历史、可能已读过那一段的下游据此补上：plugin-memory-vector 把已读过的位置按插入收录。经存档照时钟写下的新消息不发它，发的是 `message-archive:written`。
- `history:changed`：会话历史发生结构性变化（回滚删了这一轮的对话，message-archive 补记进了漏掉的消息），会话服务据此通知订阅的客户端重新取快照。

四个事件的负载都带会话 id，不能当工作流的触发源。

## 实现者

- [@aalis/plugin-memory-inmemory](../plugins/plugin-memory-inmemory.md) — 进程内 Map
- [@aalis/plugin-memory-sqlite](../plugins/plugin-memory-sqlite.md) — 持久化（默认）
- [@aalis/plugin-memory-mongodb](../plugins/plugin-memory-mongodb.md) — 远端
- [@aalis/plugin-memory-files](../plugins/plugin-memory-files.md) — 明文文件（能直接打开、手改）
- [@aalis/plugin-memory-vector](../plugins/plugin-memory-vector.md) — 向量检索（消费方，非实现方；依赖 embedding + vectorstore）
- [@aalis/plugin-memory-summary](../plugins/plugin-memory-summary.md) — 压缩摘要插件（消费方，非实现方）

## 相关

- 协议层 `Message` 在 `@aalis/schema-message`
- 向量检索见 [api-vectorstore](./api-vectorstore.md)
