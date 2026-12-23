# plugin-user-profile — 用户事实档案

**包名**：`@aalis/plugin-user-profile`  
**源码**：`packages/plugin-user-profile/src/index.ts`

## 概述

通过 LLM 从对话中提取关于用户的长期事实（喜好、经历、关系、近况），按 `platform:userId` 落库到 memory metadata 的 `user:profile` namespace，并在 LLM 调用前以 system 消息的形式注入当前轮上下文（见下文 `turn-context` 槽）。`plugin-message-archive` 落库入站消息后发出 `inbound:message:archived` 事件，本插件据此按会话和用户计数（驱动事实提取），并累加旁观关系增量（`relationIncrementWitness` 为 0 时不加分，互动次数与最近互动时戳照记），一句话只计一次（存档每条入站记录只发一次，一到就记下的那一条在它补成最终的样子时发）；`agent:input:before` 中间件（每条输入一次）在触发回复时按 triggerType 叠加 direct / immediate / interval 增量。插件停用或停机时等在途的档案编辑、事实提取和全局清空完成。档案编辑包括旁观计数、回复触发的关系分更新、页面和指令发起的删除。停用完成后，这些操作不会再写入。档案注入经 `agent:prompt` 贡献点的 `turn-context` 槽，落在对话历史之后，顺序为主发言者档案、其他参与者摘要：这一轮里点名她的输入（真人输入的 triggerType 为 direct、immediate 或没经触发判定；带来源的注入不算）的发言者都是主发言者，各给完整档案（按输入先后）；没有点名的输入时（插话、空闲开话题）没有主发言者，在场的人一律给摘要。另注册 `user_profile_lookup` 工具（按 `user_key`，或按 `platform` 加 `user_id` 查一个用户的档案）与 `profile` 一组指令，装了 webui-server 时提供「用户档案」页（见下文），并登记清理类型 `user-profile`、参与统一的 `memory:clear`：仅在 scope 为 all 时清空全部档案；会话级清理不动档案，显式选了 `user-profile` 时回一行未清理，写明是跨会话数据、只在清理全部会话时清（不带类型的会话级清理与删除会话不出这一行）。

不带 `userId` 的入站消息（如宿主通知）与带来源的注入（子代理的任务消息、好友申请与入群申请通知、定时任务等，它们不是这个账号说的话）不计数，也不写档案、不改关系分。用户事实提取只读对话（`isDialogue`，见 [schema-message](../api/schema-message.md#发言与对话的判据)）：真人发言、她看得见的回复与平台通知；指令类消息、工具记录、事件标记与带来源的消息不是谁在说话，不作为抽取语料，也不占前后文的条数。本插件没有按会话收窄的范围字段：发言者与其他参与者的事实照常跨会话注入，这些事实可能抽自别的会话（包括私聊）。

提取时新增、改写与删除事实一律要附原话（`sourceQuote`），提取输出的 `remove` 是 `[{ id, sourceQuote }]`：按行拆开，每行规整后要落在目标用户自己写的某一条话里（存档另记的发言人的话 `SpokenContent`，没记时就是归档正文本身；被引用的原文、识图、语音转写、视频描述、文件正文与合并转发都不在里面），任一片段找不到整条丢弃并记 warn。原话与他的话同样规整：NFKC（全角与半角归成同一个字）、小写，去掉 Unicode 标点、空白与不显示的字符，符号照留；规整后不含字母或数字的行（全是标点、符号或表情）不算片段，一个片段都没有的按没给原话，同样丢弃并记 warn。别人一句「他不喜欢猫了」删不掉他的事实；只给 id 的删除不执行。模型会凭空编事实，也会把别人的话、图上的字记到他头上，核对原话挡的是这两种。不设字数下限：接在问句后面的「是的」是合法的原话；也不核对事实能不能从原话推出来：每次提取要多一次调用。给提取模型看的会话历史照旧是归档正文（引用、附件描述与转发都在，供消歧），她的回复取可见正文，不带结构化输出的整串 JSON 信封。提取提示里对她的称呼取人设名（按触发提取的会话取一次 `getPersonaName`），人设服务缺席或卡没取名时用「机器人」。提取与它的重试不另设输出上限，用模型自己的（模型服务给的输出上限）：会思考的模型把思考也算在上限里，思考用多少由模型定，另设的小上限会被思考用光、正文为空。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-user-profile',
  displayName: '用户事实档案',
  subsystem: 'memory',
  uses: {
    memory,
    llm,
    events,
    hooks,
    contributions,
    config,
    logger,
    lifecycle,
    tools: optional(tools),
    commands: optional(commands),
    persona: optional(persona),
    i18n: optional(i18n),
    webui: optional(webuiServer),
  },
  apply(caps) { /* 见源码 */ },
});
```

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `extractEveryNMessages` | number | `5` | 每 N 条消息提取一次：同一用户每发 N 条消息提取一次事实，看他在这个会话里上次提取之后说的全部话；不论是否回复都计数，群里每人分开计。0 或负数表示不提取，已有档案照常注入 |
| `extractionContextMessages` | integer | `2` | 提取时每句带的前后条数：提取时他的每句话前后各带几条对话给模型参考；0 表示只给他自己的话。取非负整数，写成负数或小数时报错、插件不启用 |
| `maxFactsPerUser` | integer | `30` | 单用户事实上限：每人最多记多少条事实，超出时先淘汰已过期、不再注入的临时事实，再淘汰最久没更新的。最小为 5；要停止提取，把「每 N 条消息提取一次」设为 0 |
| `maxFactCharsPerItem` | number | `80` | 单条事实按 Unicode 码点计数，截断时省略号占一个码点 |
| `maxOtherParticipants` | number | `3` | 群聊其他参与者档案上限：群聊中除当前发言者外，最多加载多少人的档案摘要注入提示词。0 表示停用群聊多用户注入 |
| `maxFactsForOthers` | number | `5` | 其他参与者摘要条数上限：每人最多显示最近更新的 N 条事实。设为 0 时，插件只显示关系强度与互动次数，没有关系行的人不列入摘要 |
| `temporaryFactMaxAgeDays` | number | `90` | 临时事实保留天数：临时事实超过这么多天没更新，就不再注入提示词（仍留在档案里）。0 表示一直注入 |
| `relationScoreDecayPerDay` | number | `0.5` | 关系强度每日衰减：用户长期未互动时，关系强度每天衰减的分数。0 表示不衰减 |
| `relationIncrementDirect` | number | `1` | 私聊关系增量：direct 触发时每条消息增加的关系强度 |
| `relationIncrementImmediate` | number | `1.5` | 主动呼叫关系增量：群聊 @/名字主动触发时每条消息增加的关系强度 |
| `relationIncrementInterval` | number | `0.5` | 群聊被动参与关系增量：群聊频率/活跃度被动触发或普通入站消息增加的关系强度 |
| `relationIncrementWitness` | number | `0.1` | 旁观关系增量：每条入站消息不论是否回复都加的最低一档增量；回复时再叠加私聊、主动呼叫或被动参与三档之一。0 表示旁观不加分，互动次数与时间照记 |
| `allowGlobalBackfill` | boolean | `false` | 允许跨会话补齐副档案：当前会话里的候选不足时，从别的群与私聊里最近互动过的人补齐其他参与者的档案摘要，补来的另成一段「别的会话里认识的人」，写明不一定在这个会话里。关闭时只认当前会话里的真人发言，带来源的通知不算发言 |

表中略去的细节：

- `extractEveryNMessages` 设为 1 表示每条消息都尝试提取，不推荐。
- 一次提取看的范围：这个人在这个会话里待提取的各句（上次提取之后到的，压缩归档过的也读），每句带前后各 `extractionContextMessages` 条对话；重叠或首尾相接的并成一段，段与段之间一行写明中间隔了几条，每条占一行、带时间，正文里的换行写成空格（换行之后的半截不会被当成另一条、另一个人说的）；最后一句之后还没人接话时只有前文。核对原话认这些段里他自己的话。
- 提取在跑时他又说满 N 条的，跑完立刻再跑一次，只看新到的。模型调用失败、重试后仍不是合法 JSON、仍拆成几个 JSON 对象（按话题各写一份，或一项一个）或有内容却没有 `add`、`update`、`remove` 中的任何一项、返回的这三项不是数组、读写档案出错时，记一条 warn，这一批留到下一次一起提取；停用、停机时中止的模型调用不告警。每次归档时最多留两批（2N 条），包括模型还在运行的时候，超出的从最早一条开始丢弃并记一条 warn，只写条数。提取完成且没有待处理消息时释放该用户在该会话的进度，删除会话时释放该会话所有人的进度，丢弃尚未写入的提取结果。这一批的话都已不在（被清掉）或没有可用的模型时，算提取过了，不再留着；连着没有可用的模型时只记一条 warn。同一个人在几个会话里的提取一前一后跑，后一次在前一次写完之后读档案。停用、停机时，排队中的提取也不会再调用模型。待提取的进度只在内存里，重启就丢。
- 每条事实的时间线索 `timeHint` 最多保留前 40 个码点。
- `maxFactsPerUser`：超出时先淘汰过期的临时事实（见下一条），其余按 `updatedAt` 升序淘汰，淘汰时记一条 info，只写条数；小于 5 时写入按 5 算，设为 0 也不能停止提取。
- `temporaryFactMaxAgeDays` 管的是 `temporality=temporary` 的事实：过期的不再主动注入，仍留在档案里，等之后的提取更新、删除，或在超上限时先被淘汰。模型改写一条事实时没写时效的，时效照旧。
- 关系强度即档案里的 `relationScore`。插件按上次计分时间 `scoreAt` 计算衰减，缺少该字段时使用最近互动时间 `lastInteractionAt`。每次结算保留舍入差额，下次计分时带入。最近互动排序只看 `lastInteractionAt`。
- 模型调用期间清空档案或删除事实后，插件按编号跳过对已删事实的更新，按正文跳过对它们的重复新增，仍可写入新事实。模型在同一次里对一条事实又删又改时按改算。如果改写的编号既不在当前档案中，也不在提取前的快照中，插件将该条与普通新增一起按正文查重。全局清空等待已发出的保存和删除完成。插件不会用清空前读到的档案覆盖或删除清空后新建的档案。插件读取重复的事实编号时按原顺序加上唯一后缀，界面和删除操作使用同一编号。
- `user_profile_lookup` 读取失败时返回 `ok: false`，查询结果的条数与正文只包括有效事实，没有有效事实时返回 `ok: true, found: false`。

## 「用户档案」页

位置为插件详情（`/p/@aalis%2Fplugin-user-profile/profiles`），声明式，只删不改：档案里的事实是从对话里自动提取的，写错的或被人故意放入的（档案投毒）在这里删掉，不在界面上改写。不装 webui-server 时照常记档案，只是没有页面。

- **表格：** 有事实的人一行（只有关系分、没有事实的不列），列出用户键（`platform:userId`）、事实条数与最近一条事实记下的时间，最近的在前。窄时只留用户与条数。
- **详情：** 选中一个人，列出各条事实（正文、分类、时效「长期」或「近期」、记下的时间），最近的在前；底下是「清空档案」。
- **删除一条事实：** 事实那一行的「删除」，`destructive`，由宿主弹确认。按行里记的用户键与事实 id 重新读档案再删，这一条已经不在时报错、什么都不改；关系分与互动次数照旧。
- **清空档案：** 详情里的「清空档案」，`destructive`，删掉这个人的整份档案（事实连同关系强度与互动次数，与 `/profile.clear` 相同）；已经没有档案时报错。
- **刷新：** 事实变了就整页 `invalidate`：页面上的两个动作、事实提取写入、`/profile.clear`、`/profile.forget`、`/profile.clear.nuke` 与全局的 `memory:clear`。只改关系分的写入（每条入站消息都有）不算，表格上的时间取的是最近一条事实，不随它变。

## 相关

- 记忆服务契约：[api/api-memory.md](../api/api-memory.md)
- LLM 服务契约：[api/api-llm.md](../api/api-llm.md)
- 工具服务契约：[api/api-tools.md](../api/api-tools.md)
- 指令服务契约：[api/api-commands.md](../api/api-commands.md)
- 关系图：[plugin-user-relation.md](./plugin-user-relation.md)
- 入站消息归档（`inbound:message:archived` 事件来源）：[plugin-message-archive.md](./plugin-message-archive.md)
- 页面契约（「用户档案」页）：[api/api-webui.md](../api/api-webui.md)
