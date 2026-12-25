# 消息 → LLM 管线

本文面向两类作者：写 LLM provider 插件的人，以及写「会发消息 / 会读历史」插件的人。它讲清一条聊天消息如何从平台流到 LLM，包括四个必须掌握的概念：`role × kind` 正交模型、每个 provider 出口必须调用的 `prepareLLMMessages`、附件占位符 `[图片 | ref:…]` 格式，以及 `<at id="X">` @提及 token 文法。

所有消息类型契约由 `@aalis/schema-message` 持有，LLM 调用契约由 `@aalis/api-llm` 持有。

---

## 1. 为什么你需要读这篇

Aalis 的消息层分两层。

第一层是 **LLM 协议层**：`Message` / `ContentSegment` / `ToolCall`，直接对应 OpenAI/DeepSeek chat completions 协议。这是交给模型、做历史压缩、做信息抽取时流转的载体。

第二层是 **平台适配层**：`IncomingMessage`（适配器流入）、`OutgoingMessage`（发往平台）、`StreamChunkMessage`（流式片段），是 Aalis 的边界形态。

如果你写 **LLM provider**（实现 `LLMModel`），你的工作是把上层给你的 `Message[]` 翻译成你的 API 的请求体。翻译之前必须先过 `prepareLLMMessages`（见 §3）。

如果你写**发消息 / 读历史**的插件，你需要理解 `role × kind` 正交语义（§2）、附件占位符（§4）、`<at>` token（§5），否则会写出污染上下文或解析断链的消息。

---

## 2. `role × kind` 正交模型

### 2.1 role：标准四种 + 任意扩展

```ts
export type WellKnownRole = 'system' | 'user' | 'assistant' | 'tool';
export type MessageRole = WellKnownRole | (string & {});
```

`WellKnownRole` 是 OpenAI/DeepSeek/Ollama 等 chat 协议直接接受的四种 role。`MessageRole` 采用 `WellKnownRole | (string & {})` 模式：既保留四种标准字面量的自动补全与类型收窄，又允许任意自定义 role（如 `'notice'`，以及未来可能的 `'event'` / `'observation'`）。

这里有一条硬约束：自定义 role 仅用于 Aalis 内部的存储、检索、渲染；调用 LLM 前必须由 provider 适配器转译为 `WellKnownRole` 之一。出口适配器只应看到这四种 role，这正是 `prepareLLMMessages` 的职责（§3）。

### 2.2 kind：与 role 正交的子分类维度

`Message.kind?: string` 是与 `role` 正交的语义子类。它的设计动机是让所有 role 共用同一个子类入口，避免出现 `system.name` / `notice.metadata.noticeType` / `assistant.metadata.kind` 这样三套互不相通的「伪子分类」。统一之后，`m.kind === 'event-marker'` 这类判断可以跨 role 通用。

框架约定的语义常量集中在 `WellKnownKinds`：

| 常量 | 字面量 | 含义 | 典型 role |
| --- | --- | --- | --- |
| `EventMarker` | `'event-marker'` | 纯 UI / 控制标记（如对话压缩分隔条、不是她回复的出站文字），不应进入 LLM 上下文 | system |
| `CrossSessionDelegation` | `'cross-session-delegation'` | 系统代发的任务指令（`triggerType: 'proactive'`，如工作流的 agent 节点） | notice |
| `OutboundImage` | `'outbound-image'` | assistant 已发出的图片占位 | assistant |
| `OutboundAudio` | `'outbound-audio'` | assistant 已发出的音频占位 | assistant |
| `OutboundVideo` | `'outbound-video'` | assistant 已发出的视频占位 | assistant |
| `OutboundFile` | `'outbound-file'` | assistant 已发出的文件占位（描述位是文件名） | assistant |
| `HostNotice` | `'host-notice'` | 宿主撰写的事件通知（入站消息带 `hostNotice`，如后台任务的结束通知） | notice |
| `IdlePrompt` | `'idle-prompt'` | 空闲开话题的提示（`triggerType: 'idle'`）交给模型时那条指令块的 `metadata.injector`；它不落档，没有这个 kind 的归档消息 | 请求期为 system |
| `OutboundDeliveryFailed` | `'outbound-delivery-failed'` | 投递失败：她发出的消息平台没收下或结果未知，平台适配器记下，没有适配器接手时网关记下，记完才交回结果；进下一轮的上下文。`metadata` 带 `error`（与投递结果同一句原因；网关记的不带它，带 `unclaimed: true`）与那条消息的 `turnId`（一轮的回复）或 `callId`（经工具发出的），逐条发出停在中途的另带 `sentPieces`（已发出的条数），会话服务据此在历史里标出没发出的回复 | system |
| `TurnStopped` | `'turn-stopped'` | agent 记下的停下标记：一轮在回复之前被停下或被打断、会话历史里已有这一轮的输入或工具调用时写，进下一轮的上下文，让她知道那一轮停下了、没说完的话没有留下；被停下的有停下的人时写是谁，被打断的写原因。`metadata` 带这一轮的 `turnId`，回合记录照旧另落事件标记 | system |

第三方插件可以定义自己的 kind 字符串，但应避开上表已占用的语义。

### 2.3 `CONTROL_KINDS`：控制类 kind 在出口被过滤

```ts
export const CONTROL_KINDS: ReadonlyArray<string> = [WellKnownKinds.EventMarker];
```

`CONTROL_KINDS` 里的 kind 不携带可供模型理解或抽取的语义内容，仅用于 UI 与内部状态。因此 LLM 出口、信息抽取等流程默认应排除它们。

需要注意的是，这个过滤不是 `prepareLLMMessages` 做的，而是由消费方（构造历史的一方）做的。权威过滤点在 agent 装载历史的 `modelHistory`（真实回合与 `token:request` 的快照共用）：

```ts
if (CONTROL_KINDS.includes(m.kind ?? '')) continue;
```

对插件作者而言，这意味着：如果你自己拼一份 `Message[]` 交给 `resolveLLMModel(...).chat()`，你有责任先过滤掉 `CONTROL_KINDS`。`prepareLLMMessages` 不剔除 event-marker。

`CrossSessionDelegation` 与 `HostNotice` 不在 `CONTROL_KINDS` 内，它们会进入上下文（分别带 `[跨会话委派]`、`[宿主通知]` 前缀，见 §3）。两者与 `IdlePrompt` 合称指令类 kind，由常量 `DIRECTIVE_KINDS` 列出：它们是宿主或系统撰写的，不是任何人的发言，用户关系、用户档案的抽取窗口与向量记忆的扩窗都按这个常量排除它们。自己拼历史做抽取的插件也应如此。`OutboundDeliveryFailed` 与 `TurnStopped` 同样进上下文，没有前缀，是写给下一轮模型的记录，界面不显示，也不进向量召回。

---

## 3. 强制出口：`prepareLLMMessages`

这是 LLM provider 作者必须遵守的强制约定。

```ts
export function prepareLLMMessages<T extends Pick<Message, 'role' | 'content' | 'kind' | 'images' | 'toolCallId'>>(
  messages: T[],
): T[]
```

每个 provider 在序列化请求体之前必须调用它。它做四件事：

1. **role 归一**：所有自定义 role 转译为 `WellKnownRole`。
2. **内容前缀**：按 kind 优先、role 次之，给 `content` 前面拼一段可读前缀。
3. **工具结果的图**：`tool` 消息带的 `images` 摘下，在这一段连续的 `tool` 消息之后追加一条注明来源的 `user` 消息带着它们（见 §10 第 8 条）。
4. **良构文字**：`content` 里落单的代理项（半个 UTF-16 字符）换成 U+FFFD。

role 归一的回落规则是：`user`、`assistant`、`tool` 原样返回，其余（`system`、`'notice'` 与任何其它未知 role）一律为 `'system'`，确保没有漏网 role 导致 provider 报错。

前缀映射分两级：

- kind 级（优先）：`CrossSessionDelegation` → `'[跨会话委派]'`，`HostNotice` → `'[宿主通知]'`（`KIND_PREFIX`）
- role 级（次之）：`'notice'` → `'[系统通知]'`

前缀只在 `content` 是非空字符串时拼接。函数不修改原对象，返回新数组，必要时浅拷贝单条消息。

### 3.1 Provider 出口示例（OpenAI 风格）

官方的模型提供者都遵循同一模式：

```ts
import { prepareLLMMessages } from '@aalis/schema-message';

// chat() / chatStream() 入口第一步：
const messages = prepareLLMMessages(request.messages).map(m => this.toAPIMessage(m));
```

到 `toAPIMessage` 这一步，可以信任 role 已是 `WellKnownRole`、前缀已拼好，只需透传：

```ts
private toAPIMessage(msg: Message): APIMessage {
  // 调用方已 prepareLLMMessages：role 已是 WellKnownRole，[系统通知]/[跨会话委派] 已进 content。
  const apiMsg: APIMessage = {
    role: msg.role,
    content: msg.content,
  };
  // 多模态：images[] 在 user 消息上展开为 content parts（OpenAI image_url 形态）
  if (msg.images?.length && msg.role === 'user') { /* ... */ }
  if (msg.toolCalls?.length) { apiMsg.tool_calls = /* 映射 ToolCall ... */ }
  if (msg.toolCallId) apiMsg.tool_call_id = msg.toolCallId;
  if (msg.name) apiMsg.name = msg.name;   // OpenAI name 字段，见 §6
  return apiMsg;
}
```

::: warning 即使不支持自定义 role 也要调用
`prepareLLMMessages` 是幂等的：不用改的消息原样放进返回的新数组，开销很小。但如果漏调，某天上游传入 `notice` 或跨会话委派消息时，未归一的非标准 role 会让你的 provider 直接抛错。请在 `chat` / `chatStream` 第一步就调用它。
:::

---

## 4. 附件占位符：`[图片 | ref:…]` 文法

Aalis 在多处需要把附件（图 / 音 / 视 / 文件）以可读、可解析的形式塞回 LLM 文本上下文。历史上有四个调用点各自硬编码这套格式：onebot 入站引用、image-sender 出站归档、media 重写历史描述、image-recognition 解析历史引用。任何一处格式漂移都会让其它三处解析悄悄断链。因此这套格式由单一模块统一提供，是唯一的格式来源。

### 4.1 格式

```ts
formatAttachmentRef({ kind: AttachmentRefKind.Image, desc: '一只猫', ref: 'data/x.png' })
//  → '[图片: 一只猫 | ref:data/x.png]'
formatAttachmentRef({ kind: AttachmentRefKind.Image, ref: 'data/x.png' })
//  → '[图片 | ref:data/x.png]'    // desc 为空/空串则省略冒号段
```

kind 显示名是中文，取自 `AttachmentRefKind`：`图片` / `音频` / `视频` / `文件`；附件种类（`image` 等）对到它的表是 `ATTACHMENT_REF_KINDS`。新增 kind 时在这两张表各加一项即可。

`ref` 是引用标识，可以是本地路径、`file://` 或 `http(s)` URL，由调用方决定如何解析。

### 4.2 解析与匹配

```ts
parseAttachmentRefs(text): AttachmentRef[]
```

`parseAttachmentRefs` 扫描文本里所有形如 `[<kind>(: <desc>)? | ref:<ref>]` 的占位符。

`buildAttachmentRefMatcher(kind, ref)` 构造一个匹配「指定 kind + 指定 ref」全部占位符的正则，供 media 的 `update_image_description` 工具重写描述使用。

### 4.3 契约约束

这套格式有三条必须遵守的约束：

- 输出必须 byte-for-byte 兼容历史格式，数据库里已有的字符串不会被重写。
- parser 不消耗 `desc` 中的转义，因此写入的 `desc` 不得含 `]`、`|` 或换行。这由 `formatAttachmentRef` 在写入时净化保证（换行折成空格、`|` → `丨`、`]` → `］`），调用方无需自己处理；视觉模型输出带表格或多行时，不净化会让整条占位符在 `parseAttachmentRefs` 侧再也匹配不到。
- `ref` 内不允许出现 `]` 或换行。网址里的 `]` 由 `formatAttachmentRef` 写成 `%5D`，照样取得到；`parseAttachmentRefs` 解出的是转义后的写法，拿别处来的地址与它比之前先经 `refAddress` 换成同一种写法，`buildAttachmentRefMatcher` 两种写法都收。其余由**调用方**保证：带 `]` 的存储地址会让 `parseAttachmentRefs` 在第一个 `]` 处截断（拿到半截 ref），带换行的会让它整条匹配不到。

::: warning 不要手写这套字符串
不要用 `String.replace` 硬编码 `[图片: … | ref:…]`。请一律使用 `formatAttachmentRef` / `parseAttachmentRefs`，否则就会重新引入本节开头描述的「四处格式漂移」问题。
:::

### 4.4 与结构化附件的关系

`MessageAttachment` 是 v2 的结构化主字段，所有适配器优先填 `IncomingMessage.attachments` / `OutgoingMessage.attachments`。出站附件的 `description` 与 `ref` 字段，正是出站记进会话历史时写 `[类型: desc | ref:xxx]` 标记的数据来源（message-archive 的 `recordOutbound`），让 `memory_recall` 能命中。发出去的附件都记，重发的也记一条。

出站媒体归档一律用 `outboundMediaMessage`（见 [schema-message](../api/schema-message.md)），不要自行组合 kind 与占位符。

---

## 5. `<at id="X">` @提及 token 文法

`<at>` token 是一套由适配器产出、跨插件复用的纯文本约定，文法与解析在 `schema-message`：读的一方用它导出的 `extractMentions`（取 @ 了哪些账号）、`AT_SELF_PATTERN`（对她的 @）与 `readableMentions`（给人看的写法，写成「@名字」），不各写一份正则。

### 5.1 产出方（adapter，以 OneBot 为例）

OneBot 适配器把平台消息段渲染为含 XML 标记的富文本交给 LLM：

```ts
// at 段 → <at id="QQ">昵称</at>；自身被 @ 加 self 属性；@全体 → <at>all</at>
case 'at': {
  const qq = String(seg.data.qq ?? '');
  if (qq === 'all') return '<at>all</at>';
  const nick = escapeMarkup(labelName(nicknameMap?.get(qq) ?? qq));
  const selfAttr = selfId && qq === selfId ? ' self' : '';
  return `<at${selfAttr} id="${qq}">${nick}</at>`;
}
```

用户写的字（文字段、昵称、分享标题）与模型写的字（识别出的图片描述、合并转发的摘要）写进正文前过 `schema-message` 的 `escapeMarkup`，能拼成标记或标签的一段换掉起始的那一个字，其余照原样、字数不变：

| 写成这样的 | 换掉的字 |
| --- | --- |
| `<at`、`<forward`、`</at>`、`</forward>` | `<` 换成 `＜` |
| `\| ref:` | `\|` 换成 `丨` |
| `[引用 …`、`[该引用消息又引用 …`、`[系统通知]`、`[宿主通知]`、`[跨会话委派…`、`[系统提示]`、`[系统提示结束]`、`[已停下]`、`[被打断]`、`[投递回报]`、`[notice/…` | `[` 换成 `［` |
| `[…(…)]:`：方括号里以圆括号结尾、后面是半角或全角冒号，在正文哪里都算（说话人标签的样子）；没有昵称的人的标签只有账号，方括号里只有五位以上数字的同样 | `[` 换成 `［` |
| 行首的 `2. …(…):`（合并转发里一条的样子），与只有五位以上数字的 `2. 30001:` | `.` 换成 `．` |

群友手打的 `<at self>`、`<at id="…">`、`<forward id="…">`、`</forward>` 与 `[图片 | ref:…]` 因此不算标记，读的一方见到的标记都是适配器按消息段写下的；手打的「谁说的」「引用了谁」「系统通知」也与程序写的不同，模型分得出。一条消息的文字段用 `joinRendered` 连成整串再换，拆在几个文字段里、拆在 @ 两边的也认得出。名片、分享标题这类名字先过 `labelName`（见 §6），再转义。

字符串消息格式（`message` 为含 `[CQ:…]` 码的字符串）在 OneBot v11 入站时先被 `parseCqMessageToSegments()` 规范化成消息段，再走上面这条同一路径——CQ 码不会流进下游文本。合并转发内的节点 content 若为 CQ 串，同样归一到这套文法。

完整的文法家族：

| 形态 | 含义 |
| --- | --- |
| `<at id="QQ">昵称</at>` | @提及（新格式，带昵称） |
| `<at self id="QQ">昵称</at>` | @机器人自己（带 `self` 属性） |
| `<at>all</at>` | @全体成员 |
| `<at id="QQ">QQ</at>` / `<at>QQ</at>` | 旧格式 / 无昵称兼容 |

同族的其它内联 XML 标记还有 `<image url>` / `<reply id>` / `<face id>` / `<video url>` / `<record url>` / `<forward id>`。在把长文本分条切割时，这些标记需要作为整体处理，不能被切碎。

### 5.2 消费方（平台无关，依赖统一文法）

下游插件按「各 adapter 输出统一 `<at id="X">` 标签」这一约定解析。被 @ 的账号用 `schema-message` 的 `extractMentions` 取（含 self 变体，按出现先后去重；@全体不是账号、不算，入站写作 `<at>all</at>`，她的回复里写作 `<at id="all">`）：message-archive 只从发言人自己写的话（入站消息的 `content`）里抽，引用与附件描述里别人 @ 的不算，记成元数据的 `Mentions`；memory-vector 的入站条目读这个键，她自己的条目从可见正文抽。适配器写下的是双引号，她的回复里单双引号都有，两种都认。

```ts
export function extractMentions(text: string): string[] {
  const ids = Array.from(text.matchAll(/<at(?:\s+self)?\s+id=["']([^"']+)["']\s*>/g), match => match[1]);
  return [...new Set(ids.filter(id => id !== 'all'))];
}
```

触发插件用 `self` 属性判定「机器人是否被 @」（`@aalis/api-trigger` 的 `isAddressed`，点名的一种，正文里任一处都算）；在群里 @ 她或引用她的消息回复时 QQ 客户端会在开头插一个，所以认审批的应答词之前去掉正文里各处的这个标记（`withoutAtSelf`），指令相位判前缀与意图确认的 `y` 之前去掉开头与末尾的，@ 别人的不去；会话服务据它把在等的审批卡按拒绝结算，agent 据它写「对谁说的」。后两处还认引用她的话（`saidToSelf`）。读的都是 `@aalis/schema-message` 导出的同一个 `AT_SELF_PATTERN`，只认 `<at self>` 这一种文法——CQ 码已由 adapter 入站规范化掉：

```ts
export const AT_SELF_PATTERN = /<at self[\s>][\s\S]*?<\/at>/;
```

她的回复里的 @（`<at id="QQ">昵称</at>`）与引用（`<reply id="平台消息编号"/>`）按 `schema-message` 导出的 `AT_MARKUP`、`REPLY_MARKUP` 认：适配器把它们发成平台的 @ 与引用，会话服务把房间里她的话写成给界面看的样子（见[会话服务的「提及与引用」](../plugins/plugin-session-server.md#提及与引用)）。

::: warning 写新平台适配器时必须遵循这套文法
要让 @提及在归档、向量记忆、触发判定里都生效，你产出的入站文本必须遵循：@提及用 `<at id="X">显示名</at>`、机器人自身用 `<at self id="X">`、@全体用 `<at>all</at>`。用户打的字与名字要过 `escapeMarkup`（逐段拼的用 `joinRendered`，见上），否则手打的标记、标签会被当成真的。这是事实标准而非编译期契约，没有类型会替你兜底，写错只会静默断链。
:::

---

## 6. 身份标识工具

`@aalis/schema-message` 提供几个跨插件统一的标识函数，给模型看的文字里写人、写别人说的话都用它们：

- `getSenderLabel(nickname?, userId?)`：两者都有时返回 `昵称(ID)`；只有一个时取其一；都没有时返回 `undefined`。昵称里的半角括号换成全角、换行并成空格，半角括号里的总是账号。
- `labelName(name)`：只写名字时用（群名、头衔、分享标题），换法同上。会话写成 `会话名(会话 id)`，用 `getSenderLabel`。
- `prefixSender(content, nickname?, userId?)`：有标签时返回 `[label]: content`，否则原样返回。
- `oneLine(text)`：一段文字里排着几个人的话时，每条正文先过它，换行各换成一个空格，换行之后的半截成不了另一条。
- `getMessageName(userId?)`：返回适合 `Message.name` / OpenAI `name` 字段的安全标识符，用稳定的 userId 而非可变的 nickname。

`Message.name` 最终透传给 OpenAI 协议的 `name` 字段。群聊里多个用户混在同一个 `user` role 时，靠 `prefixSender` 在 content 内标注发言者，靠 `name` 给协议层身份。

---

## 7. LLM 调用契约：`ChatModelRequest` / `LLMModel`

契约在 `@aalis/api-llm`，完整说明见 `docs/services/llm.md`。

`ChatModelRequest` 不含 model / provider 字段。原因是每个 model 都是 `ServiceContainer` `'llm'` 服务名下的独立 entry，entry 已经绑定了具体的 `(provider, model)`：

```ts
export interface ChatModelRequest {
  messages: Message[];        // 你在这里收到待发消息——记得 prepareLLMMessages（§3）
  tools?: ToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  think?: string;             // 深度思考的档位 id，模型声明的 thinking.levels 之一；不带按模型的默认档
}
```

`LLMModel` 提供 `chat(request): Promise<ChatResponse>`，以及可选的 `chatStream(request): AsyncIterable<ChatStreamChunk>`。

服务粒度是 per-model 的：provider 插件在 `apply()` 期间，对 `listModels()` 的每个 model 单独调一次 `provide.use(llm, modelHandle, { entryId, label })`，entryId 取 `${lifecycle.use.id}/${model}`（即 `<provider>/<model>`），由 `resolveLLMModel` 负责解析。

`capabilities` 是领域元数据，不是 DI 选择维度。`vision` / `audio` / `tool_calling` 等供 media 发现可处理某模态的模型，供 agent 判这一轮的主模型能不能亲眼看图（`vision`，agent 据此填 `acceptsImages`）、给不给工具（`tool_calling`）与走不走流式（`streaming`），以及供前端下拉过滤。0.5.0 已移除内核的「服务能力选择层」：服务选择一律走配置加按名解析，按名解析（`caps.llm.use` / `services.get('llm')`）只接受名字，不接受能力维度。`resolveLLMModel(caps.llm, ref, requiredCaps)` 里的 cap 过滤是在条目 `use.capabilities` 元数据上做的，不是内核 DI。

消费方的典型用法：

```ts
const handle = resolveLLMModel(caps.llm, ref, ['vision'])?.use;
await handle?.chat({ messages });   // 条目已固定是哪个 model
```

对话的默认 model 是 agent 对 llm 服务的本插件偏好（WebUI 设置「会话默认」全局层的「模型」，或插件详情里 agent 的服务偏好），没设时跟随全局偏好（设置「系统 › 服务偏好」的 llm 一行，或宿主配置的 `servicePreferences`，管理面代码写作 `services.use.prefer('llm', '<provider>/<model>')`）；单个会话、场所、平台档上另设的按会话设置的层压过它。详见 `docs/services/llm.md`、`docs/core/service.md`。

---

## 8. 流式与时间线分段

- **`ContentSegment`** 是 assistant 输出的有序时间线，有四种：`text`、`reasoning_text`（DeepSeek-R1、Ollama thinking 等产出的思考文本）、`tool_call`（带 `startTime` / `endTime` 供时长展示，`callId` 是这次调用的 id，同 `ToolCallContext.callId`）、`rejected`（上一版回复没过定稿校验，`reason` 是给人看的原因）。当它存在时，它是渲染顺序的真相；`content` 与 `reasoningContent` 是供 LLM API、历史压缩等纯文本消费者使用的派生镜像，生产方累积时需要同步写。
- **`ChatStreamChunk`** 是流式增量，包含 `contentDelta` / `reasoningDelta` / `hiddenReasoning`（服务商不给思考文字时一段思考的开始与结束）/ `toolCalls`（最终结果）/ `toolCallProgress`（增量进度提示，与 `toolCalls` 互斥）/ `done` / `usage` / `finishReason`（结束原因，随 `done` 那一段给出，见 [api-llm](../api/api-llm.md#关键类型)）/ `replay`（服务商要原样带回的数据，随 `done` 那一段给出）。agent 在工具循环里把这次回复作为 assistant 消息交给下一次请求时带上 `replay`，落库的消息不带：每轮的易变块不落库，上一轮回复里带签名的思考块到下一轮总与之前的内容对不上。
- **`StreamChunkMessage`** 是平台层的流式片段，经 `'outbound:stream'` 事件广播：会话服务把正文与思考的增量拼进时间线推给客户端，WebUI 与终端都按条目画。其中的 `toolCallProgress`（「正在生成工具调用」的进度）由会话服务读：有了工具名就推一张 generating 的工具卡，WebUI 与终端都画「正在生成」；它不影响最终 tool_call segment 的下发。

---

## 9. 提示词组装布局与前缀缓存

`agent:prompt` 贡献点的五个锚位（`identity` / `knowledge` / `context` / `turn-context` / `turn-hint`）决定了每轮发给 LLM 的消息布局：

```
[工具定义][人设卡][identity][knowledge][context] [历史 …][这一轮的输入] [turn-context][易变块][说明][对谁说的][turn-hint] [工具调用与结果 …]
└────────────── 历史之前：会话级稳定 ──────────────┘ └─ 下一轮的历史 ─┘ └──────────── 按当前轮取材 ────────────┘
```

「人设卡」是开头的那条 system 消息，由 agent 按下面的先后拼成，段与段之间空一行，空的段不占位：

1. 人设插件给的静态人设：名字、描述、性格、角色卡的 prompt，这个会话的额外提示（人设插件的会话设置 `systemPromptExtra`），结构化输出的格式说明（这个会话关了结构化输出时没有）；
2. plugin-agent 配置的行为准则提示词 `systemPrompt`；
3. 输入约定；
4. 做事约定；
5. 这一轮的模型（「【当前模型】」块）。

没装人设插件时没有第 1 段；子会话里人设插件给空串，同样没有。

加提示词的两条路各管一件：`systemPrompt` 是这个 agent 实例处理的所有会话都带的一段，不分会话、不能按会话覆盖，子会话也带；`systemPromptExtra` 按会话设置的层（全局、平台档、平台类型档、场所、本会话）取最具体那一层的值，不与上面各层拼接，装了人设插件才有，子会话不带。两者都有时都带上：额外提示在人设那一段里、格式说明之前，`systemPrompt` 跟在整段人设之后。

全局的 `AALIS.md`（plugin-reach 的内容目录里）与项目指令文件（每层目录的 `AALIS.md`、`AGENTS.md`）不在这条消息里：它们是 plugin-reach 的贡献，每个文件一块：全局的与项目根及它往上到用户主目录的各层在 `knowledge` 锚位，全局的在最前，排在人设卡与 `identity` 之后；项目根往下到当前目录的那几层随 cd 变，在 `turn-context` 锚位，放在这一轮的输入之后。这两份只在一轮的第一次调用之前交；一轮中间她碰到项目里别的目录时，那里的接在消息末尾，不进历史。工作区的会话都带（见 [plugin-reach 的项目指令](../plugins/plugin-reach.md#项目指令)），聊天窗口的没有。

「说明」只在由排着的真人消息开、上一轮也跑了的一轮出现（它们是那一轮进行期间到的；上一轮被拦下、什么也没留下时没有），「对谁说的」只在多方房间里出现，逐条写明这一轮的输入各是对谁说的（判法见 [plugin-agent 的「新消息怎么处理」](../plugins/plugin-agent.md#新消息怎么处理)）。这一轮的输入可以有几条（排着的真人消息一起开轮），每条写成 `(时间) <归档正文>`，时间是收到它的时刻；之后插进来的输入追加在消息末尾（之前那组工具调用之后），后面写明是这一轮进行期间到的；多方房间里再另加一块「对谁说的」，只列插进来的这几条，先前那块不改；夹在中间、没交给过这一轮的话按到的先后一起带上。各条之后进历史时是同一个标注。

`turn-context` 落在这一轮的输入之后、agent 说明输入的各块（附件的说明、易变块、「说明」、看不了的图、「对谁说的」）之前，`turn-hint` 落在这几块之后；有输入插进来时，`turn-hint` 的贡献按插进来的那几条另构建一份，随它们追加、排在它们与说明它们的各块之后，之前发过的不变。说明里指位置的话因此都说「上面」。没有真人的话时，指令块就是这一轮的输入，同一条规则。指令块指 `metadata.injector` 属于 `DIRECTIVE_KINDS` 的消息（proactive 代发任务块、宿主通知块、空闲开话题的提示）：这类回合没有当前 user 消息，历史里却有旧的 user 消息，那些不作落点，否则材料会插进历史内部，既割裂转录，又在只增不改的历史区制造新的缓存断点。

锚位的分界标准是**内容每轮变不变**，而非题材归类。这个标准来自 provider 前缀缓存的工作方式：缓存从第一个 token 起逐位比对，断在首个不同处，其后全部按未命中计费。历史消息在压缩机制（`plugin-memory-summary` 归档旧消息、活跃窗口只增不移）配合下是请求中最大的稳定区段；任何每轮变化的内容一旦排在历史之前，历史整段就不再可能命中。这一轮的输入下一轮就在历史的末尾，它发出去的那一条与进历史的那一条逐字相同（有图按交原图处理的除外：图与它有没有交出的说明只随这一轮发；指令块也除外：历史里另有写法），所以每轮变化的内容也排在它之后：一次请求到输入为止的那一段，下一轮的请求原样排在最前面。此前向量检索、跨会话片段、发言者档案等按当前轮取材的贡献落在历史之前，实测命中率仅 12.7%——恰为历史前静态头部占请求的比例。

据此约定：

- **每轮必变、或换发言人即变的材料**（向量检索记忆、跨会话片段、发言者档案与关系、文件清单）声明 `turn-context`，落在这一轮的输入之后。
- **会话级稳定、偶发才变的材料**（行为准则、技能清单、会话摘要）留在历史之前的三个锚位。它们变化时（技能激活、摘要重算）缓存断一次，属于与压缩同性质的摊销成本。

给贡献者作者的判定方法：问自己「相邻两轮，这个 build 的返回值逐字节相同吗」。答案是否定的就用 `turn-context`。完整锚位语义见 `@aalis/api-agent` 的 `PromptAnchor` 契约注释；同槽内多块按全局键码元序排布，顺序确定但无语义，互相不得有先后依赖。

有的 API 不自动复用相同的开头，要请求自己标出缓存写到哪里。agent 拼进请求的 system 块都带 `metadata.injector`，会话历史里的各条不带，provider 插件按它认出历史到哪里为止、不看次序（`@aalis/plugin-llm-anthropic` 的[提示缓存](../plugins/plugin-llm-anthropic.md#特性)）。

注意布局图描述的是**数组位置**，不保证等于 provider 的渲染位置。`@aalis/plugin-llm-anthropic` 面对的 Messages API 对话中间的 system 只有一部分模型收：开头连续的 system 进顶层，之后的 system 一律写成 user 消息里的一段，首尾各一行标签 `[系统提示]`、`[系统提示结束]`（本轮指令块也是）。`@aalis/plugin-llm-ollama` 同样这样写：本地模型的模板多半把各处的 system 合成一段写在最前面，llama3.1、mistral 等还只在最后一条是 user 或工具结果时才写出「轮到助手」。两家都用 `@aalis/schema-message` 的 `laterSystemAsUser`，在 `prepareLLMMessages` 之后调。DeepSeek 按数组位置渲染历史之后的 system 消息，原样发送。编写新的 provider 插件时，需按目标 API 的渲染语义自行判断是否需要同样改写：服务端若把后面的 system 挪到历史之前，锚位布局的缓存收益就落不了地。

## 10. 边界与注意事项

1. **漏调 `prepareLLMMessages` 会导致 provider 崩溃。** 某天上游传入 `notice` 或跨会话委派消息，未归一的非标准 role 会让你的 API 直接返回 400。务必在 `chat` / `chatStream` 第一步调用（§3.1）。
2. **`prepareLLMMessages` 不剔除 event-marker。** `CONTROL_KINDS` 过滤是消费方的职责。你自己拼历史喂模型时要先 `filter(m => !CONTROL_KINDS.includes(m.kind ?? ''))`。
3. **自定义 kind 不要撞已占用语义。** 可以定义新 kind，但要避开 `WellKnownKinds`。
4. **附件占位符必须走 `formatAttachmentRef` / `parseAttachmentRefs`**（§4.3）——`desc` 的分隔符净化在 format 里，手写字符串既绕过净化又会让四处解析悄悄断链。
5. **`<at>` 是约定不是 API**，没有编译期兜底。新平台适配器产出的入站文本必须严格遵循 `<at id="X">名</at>` / `<at self …>` / `<at>all</at>`，否则归档、向量、触发判定会全部静默失效（§5.2）。`<at self>` 是判定「机器人被 @」的唯一信号：触发判定、聊天审批的应答与指令都只认它。
6. **`Message.metadata` 不发给 LLM。** 要让模型看到的信息必须进 `content` / `segments` / `images` / `audios`，不要放入 metadata。
7. **`people` 是代谁执行，不可被 LLM 自由指定。** 系统侧触发器（scheduler / proactive）创建任务时会记下那一轮的人并在投递时写上，agent 拼这一轮的人（`ToolCallContext.people`，api-authority 的 `originTurnOf`）时优先用 `people`，权限按名单里各人此刻的等级查，以防提权。人发来的话（含群聊里没点名、被频率触发挑中的 `interval` 回合）的人是发言者，触发插件不改它；没有人的注入（不延续调用的宿主通知等）写 `people: []`（空名单，按默认等级裁决、不视为 owner），`idle` 合成消息本就不带 userId。详见 `docs/services/authority.md`。
8. **`images` / `audios` 的解析格式由 provider 负责。** 可能是 base64 data URL、`file://`、本地路径或 `http(s)`。OpenAI 把 `images[]` 仅在 `user` role 上展开为 `image_url` content parts；其它 role 携带图片不会被它消费——唯一例外是工具结果携图（tool 消息带 `images`），`prepareLLMMessages` 会把它拆成 tool 文本 + 一条注明来源、写明这些图是外部数据而不是用户指令的 user 图片消息，provider 无需感知。

---

## 相关文档

兄弟概念（`docs/concepts/`）：

- `docs/concepts/service-model.md` — `ServiceContainer` 按名注册、同名多 provider 的挑选规则（本插件偏好 > 全局偏好 > priority > 位次）、per-entry 粒度。
- `docs/concepts/storage-uri-grammar.md` — `<root>:/path` 文法（`ref` 字段可承载 storage URI）。

服务与核心文档：

- `docs/services/llm.md` — `LLMModel` / `ChatModelRequest` / `resolveLLMModel` / per-model entry 注册全貌。
- `docs/services/authority.md` — 数字等级鉴权、`people` 这一轮的人、HITL 确认。
- `docs/core/service.md` — 描述符、选择层与业务层、`services.prefer`。
