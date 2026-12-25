# message 服务（契约包速查）

> **这不是一个 DI 服务。** `@aalis/schema-message` 是**纯契约包**——只导出消息载体类型、`WellKnownRole`/`WellKnownKinds`、`prepareLLMMessages`、附件占位符文法、发送者标识工具，外加经 declaration merging 注入的几个事件。**没有任何插件用 `provide.use(message, …)` 注册运行时服务，也没有 `caps.message.use`**。
>
> 包元数据也证明这一点：`packages/schema-message/package.json` **没有** `aalis.service` 字段，keyword 是 `aalis-schema`（不是 `aalis-plugin`，不会被当作插件加载）。第三方作者**不是「实现/消费 message 服务」**，而是 **import 这些类型/函数**来写自己的 LLM provider / 适配器 / 读历史的插件。

## 本页用途

完整语义（`role × kind` 正交模型、强制出口 `prepareLLMMessages`、附件 `[图片 | ref:…]` 文法、`<at id="X">` @提及约定、流式分段、`people` 这一轮的人、边界与注意事项）**均在概念文档中完整阐述**：

> **→ [`docs/concepts/message-llm-pipeline.md`](../concepts/message-llm-pipeline.md)**（写 LLM provider 或写「会发消息/会读历史」插件前必读）

本页仅提供**导出符号速查表**，按文件归档；每项标注真实 `file:line`，语义细节见概念文档对应小节。

---

## 导出速查（`@aalis/schema-message`）

### LLM 协议层类型 — `src/index.ts`

| 符号 | 类别 | file:line | 说明 |
| --- | --- | --- | --- |
| `Message` | interface | `index.ts` | LLM 对话上下文消息主体：`role`/`content`/`toolCalls`/`name`/`kind`/`segments`/`images`/`audios`/`metadata` 等 |
| `ToolCall` | interface | `index.ts` | assistant 消息的 `tool_calls` 载荷（OpenAI 协议字段：`id`/`type:'function'`/`function{name,arguments}`） |
| `ContentSegment` | type（四联合） | `index.ts` | assistant 输出的有序时间线：`text` / `reasoning_text` / `tool_call`（带 `startTime`/`endTime` 与这次调用的 `callId`） / `rejected`（上一版没过定稿校验，带原因） |
| `WellKnownRole` | type | `index.ts` | `'system' \| 'user' \| 'assistant' \| 'tool'`——chat 协议直接接受的四种 |
| `MessageRole` | type | `index.ts` | `WellKnownRole \| (string & {})`——四种标准 + 任意扩展 role（如 `'notice'`） |

### 平台适配层类型 — `src/index.ts`

| 符号 | 类别 | file:line | 说明 |
| --- | --- | --- | --- |
| `IncomingMessage` | interface | `index.ts` | 从适配器流入的原始消息：会话上下文 + `attachments` + `triggerType` + `people`（代谁执行）等 |
| `OutgoingMessage` | interface | `index.ts` | 发往平台的回复：`content`/`attachments`/`source`/`modelInfo` |
| `StreamChunkMessage` | interface | `index.ts` | 流式片段（经 `'outbound:stream'` 事件发往前端）：`turnId`（所在回合）/`contentDelta`/`reasoningDelta`/`hiddenReasoning`（不给文字的思考的开始与结束）/`toolCallProgress`/`reasoningTokens`（这次模型调用里思考用的 token）/`done`/`toolLimitReached` |
| `MessageAttachment` | interface | `index.ts` | v2 多模态附件统一载体：`kind`/`data`/`mimeType`/`description`/`ref` 等 |

### LLM 出口工具（值导出）— `src/index.ts`

| 符号 | 类别 | file:line | 说明 |
| --- | --- | --- | --- |
| `WellKnownKinds` | const 对象 | `index.ts` | 约定 kind 常量：`EventMarker`/`CrossSessionDelegation`/`OutboundImage`/`OutboundAudio`/`OutboundVideo`/`OutboundFile`/`HostNotice`/`IdlePrompt`/`OutboundDeliveryFailed`/`TurnStopped` |
| `WellKnownKind` | type | `index.ts` | `WellKnownKinds` 值的联合 |
| `WellKnownMetadataKeys` | const 对象 | `index.ts` | 跨插件约定的 `Message.metadata` 键，写方与读方都引用它：可见正文、发言人写的话、附件清单与随附的转发、发送者前缀的标签与被 @ 的人、说话人、说话所在的群与会话类型、平台侧的消息 id、来源、宿主通知的种类、id 与给界面的事实、回合与工具调用的 id、回复的模型与 token、发出附件原样的地址与名字、投递失败的原因；各键谁写谁读见 [schema-message 的「存档元数据的键」](../api/schema-message.md#存档元数据的键) |
| `ArchivedAttachment` | interface | `index.ts` | 存档里提问带的一个附件（`WellKnownMetadataKeys.Attachments` 的一项）：`kind`/`name`/`ref`（存储地址或网址）/`description`/`descriptionReused`/`recognition`（识别的起止） |
| `ForwardedChat` | interface | `index.ts` | 随入站消息转发来的一段聊天记录（`IncomingMessage.forwards` 的一项）：`id`、给模型的展开 `content`、给界面的事实 `facts`、展开的起止 `expansion` |
| `ForwardFacts` | interface | `index.ts` | 一段转发给界面的事实：`count`/`participants`（前 8 个）/`unlisted`/`text`（摘要或可能截断的原文）/`cutOff` |
| `TimeSpan` | interface | `index.ts` | 做一件事的起止：`startedAt`/`endedAt`，毫秒时刻 |
| `ArchivedForward` | type | `index.ts` | 存档记下的一段转发（`WellKnownMetadataKeys.Forwards` 的一项）：`ForwardedChat` 去掉 `content` |
| `CONTROL_KINDS` | const 数组 | `index.ts` | 控制类 kind（当前仅 `EventMarker`）——**消费方拼装历史时须自行过滤**（并非 `prepareLLMMessages` 的职责） |
| `DIRECTIVE_KINDS` | const 数组 | `index.ts` | 指令类 kind（`CrossSessionDelegation`、`HostNotice`、`IdlePrompt`）：宿主或系统撰写、不是任何人发言。归档消息属于它时抽取与记忆扩窗跳过；请求期 `metadata.injector` 属于它时是本轮指令块（见 [schema-message](../api/schema-message.md)） |
| `prepareLLMMessages(messages)` | function | `index.ts` | **LLM provider 出口必调**：归一 role、加前缀，工具结果带的图另拆成一条 `user` 消息，落单的代理项换成 U+FFFD；不改原对象，返回新数组；幂等 |
| `laterSystemAsUser(messages)` | function | `index.ts` | 只在开头收 system 的服务商在 `prepareLLMMessages` 之后调：开头连续的 system（到本轮的指令块为止）留着，之后的各写成 `user` 的一段，首尾各一行 `[系统提示]`、`[系统提示结束]`，正文里照抄来的结束标签换掉起始的字，没有字的不写；不改原对象 |
| `isDirectiveBlock(message)` | function | `index.ts` | 请求里的一条是不是本轮的指令块：`metadata.injector` 属于 `DIRECTIVE_KINDS` |
| `outboundMediaMessage(kind, ref, { desc, source }?)` | function | `index.ts` | 发出的图片、音频、视频与文件在会话历史里的记法：`kind` 为 `OutboundImage`/`OutboundAudio`/`OutboundVideo`/`OutboundFile`，正文是附件引用占位符（文件的描述位记文件名）；`source` 是 agent 的是她发的（role `assistant`），其余是插件发的（role `notice`，进模型时是系统通知）；时间戳与 `metadata` 由调用方补上。出站附件的归档一律用它，`memory_recall` 与会话服务回看历史才能按同一格式命中、还原 |
| `outboundMarkerMessage(msg)` | function | `index.ts` | 不是她回复的出站文字（`source` 不是 agent）在会话历史里的记法：一条事件标记，元数据记 `Text`（有才记）；她的回复与空文字回 `undefined`，时间戳与出站的 `Source`、`TurnId`、`CallId` 由调用方补上。不是她回复的出站文字的归档一律用它，会话服务回看历史才能还原成同样的通知 |

> `prepareLLMMessages` 签名：`<T extends Pick<Message, 'role' \| 'content' \| 'kind' \| 'images' \| 'toolCallId'>>(messages: T[]): T[]`（`index.ts`）。语义、为何必调、为何不剔 event-marker——见概念文档 §3 + §10。

### 附件占位符文法 — `src/attachment-ref.ts`（经 `index.ts` 转出）

| 符号 | 类别 | file:line | 说明 |
| --- | --- | --- | --- |
| `AttachmentRefKind` | const 对象 + type | `attachment-ref.ts` | 中文显示名：`图片`/`音频`/`视频`/`文件` |
| `ATTACHMENT_REF_KINDS` | const 对象 | `attachment-ref.ts` | 附件种类（`MessageAttachment['kind']`）→ `AttachmentRefKind`，写引用与按种类认引用的各方共用这一份 |
| `AttachmentRef` | interface | `attachment-ref.ts` | `{ kind, desc?, ref }` |
| `formatAttachmentRef(r)` | function | `attachment-ref.ts` | `→ '[图片: desc \| ref:xxx]'`（desc 空则省冒号段；desc 自动单行化，`\|` → `丨`、`]` → `］`；网址里的 `]` 写成 `%5D`） |
| `parseAttachmentRefs(text)` | function | `attachment-ref.ts` | 扫描全部 `[<kind>(: <desc>)? \| ref:<ref>]` 占位符 |
| `buildAttachmentRefMatcher(kind, ref)` | function | `attachment-ref.ts` | 构造匹配「指定 kind + 指定 ref」全部占位符的正则 |
| `refAddress(address)` | function | `attachment-ref.ts` | 地址在引用里的写法：网址里的 `]` 写成 `%5D`，存储地址原样。拿别处来的地址与解出的 ref 比之前先换成它 |

> 契约约束：byte-for-byte 兼容历史；写入方须保证存储地址不含 `]`。不要手动拼接字符串，见概念文档 §4。

### 发送者标识工具 — `src/identity.ts`（经 `index.ts` 转出）

| 符号 | file:line | 说明 |
| --- | --- | --- |
| `getSenderLabel(nickname?, userId?)` | `identity.ts` | 两者都有 → `昵称(ID)`；否则取其一；都无 → `undefined`；昵称按 `labelName` 写 |
| `labelName(name)` | `identity.ts` | 别人起的名字写进标签：半角括号换成全角、换行与连着的空白并成一个空格 |
| `prefixSender(content, nickname?, userId?)` | `identity.ts` | 有标签 → `[label]: content`，否则原样 |
| `stripSenderPrefix(content, label)` | `identity.ts` | `content` 以 `[label]: ` 开头 → 去掉这一段，否则原样；`label` 取存档记下的 `SenderLabel`，没有时原样 |
| `getMessageName(userId?)` | `identity.ts` | 给 `Message.name` / OpenAI `name` 字段用的稳定标识符（用 userId 不用 nickname） |

### 别人写的正文 — `src/markup.ts`（经 `index.ts` 转出）

| 符号 | file:line | 说明 |
| --- | --- | --- |
| `escapeMarkup(text)` | `markup.ts` | 能拼成标记（@、转发占位、附件引用）或标签（说话人、引用、系统通知、系统提示、投递回报这类程序写的、合并转发里的一条）的一段换掉起始的那一个字，字数不变 |
| `joinRendered(parts)` | `markup.ts` | 逐段写出的拼成正文：程序写的段照原样，用户写的字（`{ user }`）连成整串过 `escapeMarkup` |
| `oneLine(text)` | `markup.ts` | 四种行分隔符各换成一个空格，字数不变 |

### 入站消息的归档文本 — `src/incoming-content.ts`（经 `index.ts` 转出）

| 符号 | file:line | 说明 |
| --- | --- | --- |
| `buildIncomingContent(incoming, speaker?)` | `incoming-content.ts` | 入站消息 → 归档文本：转发的展开换回正文里占位的位置，再加发送者前缀（给了说话人才加，说话人按 api-message-archive 的 `speakerOf`）+ 引用回复 + `_attachmentDescriptions`。只拼接，不触发识别；要与存档逐字一致的整句用 api-message-archive 的 `incomingContent` |
| `forwardPlaceholder(id)` | `incoming-content.ts` | 正文里一段转发所在位置的占位（`<forward id="…">[合并转发消息]</forward>`），适配器写进 `content` |
| `withForwards(content, forwards)` | `incoming-content.ts` | 正文里的转发占位换成对应的展开；没有对应展开的占位原样留着 |

### 事件（declaration merging 注入 `@aalis/api-events` 的 `EventMap`）— `src/index.ts`

| 事件名 | payload | 说明 |
| --- | --- | --- |
| `'inbound:message'` | `[IncomingMessage]` | 适配器流入的入站消息 |
| `'inbound:message:archived'` | `[{ sessionId, incoming: IncomingMessage, archivedMessage: Message }]` | 入站在会话历史里的记录定下来了，每条记录发一次（无论是否触发回复都发；一到就记下的那一条记下时不发，交给 `archiveIncoming` 补成最终的样子时发，没交给它的不发） |
| `'assistant:message:archived'` | `[{ sessionId, message: Message }]` | 她的一条回复记进了会话历史：role 为 `assistant`、有正文且不带工具调用的一条落库之后由存档发（她发出的附件记下的一条也算） |
| `'outbound:message'` | `[OutgoingMessage]` | 发往平台的回复 |
| `'outbound:delivered'` | `[OutgoingMessage]` | 送达之后的消息快照，给存档与旁观者用：`content` 只在文字送达时有，`attachments` 只含成功的附件。认领回执的适配器在送达后对每条消息都发（只有文字的也发），存档据此调 `recordOutbound` 记进会话历史；送达本身就是写进会话历史的适配器（WebUI）不发，改为直接调 `recordOutbound` |
| `'outbound:stream'` | `[StreamChunkMessage]` | 流式片段（发往 WebUI 等前端） |
| `'session:step'` | `[SessionStepMessage]` | 会话里要等上一阵的一步处理（识别附件、压缩上下文等）的进度，由做这一步的一方发，见 [schema-message 的「事件」](../api/schema-message.md) |

> 该包仅以 `import type {} from '@aalis/core'` 锚定模块身份做增强（`index.ts`），运行时无副作用。listen/emit 这些事件的方式见 `docs/core/context.md` / `docs/concepts/service-model.md`。

---

## 谁 import 它（典型消费点，全部 file:line 实测）

不是「消费 message 服务」，而是 import 上面这些符号。代表性站点：

- **LLM provider 出口必调 `prepareLLMMessages`**：`util-openai-compat/src/client.ts`（plugin-llm-openai 与 plugin-llm-deepseek 共用）、`plugin-llm-ollama/src/index.ts`、`plugin-llm-anthropic/src/index.ts`。
- **`CONTROL_KINDS` 过滤**（消费方职责）：`plugin-agent/src/index.ts`。
- **附件占位符**：产出于 `plugin-adapter-onebot/src/index.ts`、`plugin-image-sender/src/index.ts`；重写/解析于 `plugin-media/src/tools.ts`。
- **发送者标识**：`plugin-agent/src/index.ts`、`plugin-message-archive/src/index.ts`、`plugin-memory-vector/src/index.ts`、`plugin-adapter-onebot/src/index.ts`。
- 全仓有 ~40 个包 import `@aalis/schema-message`（消息是跨层公共载体）。

---

## 相关文档

- **[`docs/concepts/message-llm-pipeline.md`](../concepts/message-llm-pipeline.md)** — 本契约的**权威语义文档**（role×kind、`prepareLLMMessages`、附件、`<at>`、流式、`people`、注意事项）。本页是它的导出速查附录。
- [`docs/services/llm.md`](./llm.md) — `LLMModel` / `ChatModelRequest` / `resolveLLMModel`：`Message[]` 真正被发出去的地方（forward-ref，可能尚未落地）。
- [`docs/concepts/service-model.md`](../concepts/service-model.md) — `ServiceContainer` 按名注册与事件机制（本包只用事件增强，不注册服务）。
- [`docs/concepts/manifest-metadata.md`](../concepts/manifest-metadata.md) — `aalis.service` 双源约定与包类型关键词（本包以 `aalis-schema` 关键词标识，没有 `aalis.service`）。
- [`docs/concepts/storage-uri-grammar.md`](../concepts/storage-uri-grammar.md) — `MessageAttachment.ref` / `AttachmentRef.ref` 可承载 `<root>:/path` storage URI。
- [`docs/concepts/security-model.md`](../concepts/security-model.md) — `IncomingMessage.people` 这一轮的人、防 LLM 提权（概念文档 §9.7）。

**权威源码**：`packages/schema-message/src/index.ts`、`packages/schema-message/src/attachment-ref.ts`、`packages/schema-message/src/identity.ts`、`packages/schema-message/src/incoming-content.ts`。
