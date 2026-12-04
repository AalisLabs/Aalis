# plugin-checkpoint — 会话检查点：保存与回滚对话状态

**包名**: `@aalis/plugin-checkpoint`  
**源码**: `packages/plugin-checkpoint/src/index.ts`  
**契约**: [api-checkpoint](../api/api-checkpoint.md)（服务描述符 `checkpoint` 与对外类型）

## 概述

在 LLM 一次回合期间按真实路径记录经存储的本机文件视图（文件工具用它，见 [api-storage](../api/api-storage.md#本机文件视图)）做的写入、删除与移动，在改动发生前备份原始文件内容，用户可经会话协议的 `turn/rewind` 回滚整轮操作（见 `packages/plugin-checkpoint/src/service.ts` 头部注释）。`plugin-storage-local` 的本机文件视图在执行 `writeFile` / `delete` / `move` 之前与新建目录之前，若这次改动处在一个进行中的回合里，经 `checkpoint` 服务的 `beforeMutate` 对待修改的路径做一次性快照（同一回合内同一路径只保留最早的原始内容；存储地址的各方法不交检查点，checkpoint 自身的备份与清单、各插件经存储地址写的数据都不进回合；数据目录的 `tmp` 下（各会话的临时区）不记录：那里是临时文件，清理不经检查点，记了回滚只会报找不到，移动只有两端都在它下面才不记（移进来的要能撤掉、移出去的要能移回），`tmp` 的真实路径在激活时经存储的 `resolveLocalPath('tmp:/')` 取（存储不支持它时插件激活失败）；其余路径照常记录）；回合由 `agent:turn:before` 维护：这个钩子的 `next` 就是一轮的全部（后续中间件、输入的归档、模型调用、工具、回合结束钩子），插件用 agent 给的 `turnId` 把它包成一轮，回合 id 与 agent 的回合 id 相同，`next` 返回（含被下游拦下、出错）即提交；只包「记检查点的会话」`coverage` 覆盖的会话（见「配置」）。活跃回合按 `turnId` 记：几轮可以同时在跑（不同会话的回合并发；同一会话一轮接一轮），一次改动只记进它所在的那一轮，按写入发生在哪一轮的异步上下文里认；回合里起的异步任务在回合提交之后才写入的不记（转到后台的工具调用也在此列：回合不等它就提交，之后写的文件不进这一轮，回滚撤不回，清单里也没有标记），回合之外的改动（回滚本身、别的插件在后台的写入）也不记进任何一轮。命令（`exec`、`run_*` 起的子进程）与外部工具（如 MCP 工具）的副作用不经本机文件视图，不在保护范围内；不逐轮判这一轮调没调用它们，回滚确认里固定写明命令与外部工具的效果撤不回。插件登记清理类型 `checkpoint`、参与 `memory:clear` 钩子，`/clear` 与会话删除时同步清理对应 checkpoint；插件上下文销毁时（停机、重载、卸载与配置变更均会触发）提交所有未结束的活跃回合（几轮一起提交）。检查点按 `<rootDir>/<会话>/<回合>/` 存，目录名由会话 id、回合 id 一一对应地转成：只留小写字母、数字与 `-`，其余每个 UTF-16 码元（含 `_`、`.` 与大写字母）写成 `_` 加四位十六进制，大小写不敏感的文件系统上不撞，id 为 `..` 时也不出 `rootDir`。进程崩溃或被杀时在跑的回合只落下了备份、没有清单，这个会话下一次提交回合时删掉；还在跑的与正在提交的回合不删，清单在但读不出的（损坏、权限被拒）留着排查。快照先看大小，超过 `maxFileSize` 的不读内容；记下原文件的权限位，写回删掉或移走的文件时照它新建。目录级改动没有内容可备份：递归删除记为 `skipped`，回滚时如实计入 `errors` 而非报成功；这一轮新建的目录（写文件、移动时顺带建的上级目录与 `file_mkdir` 建的）各记一条，回滚走到它时（在它下面建的已先撤掉）经本机文件视图的 `rmdir` 删，不空、不在、不是目录了都不动、不报，不计进 `deleted`，「改动」里也不列；改名与移动在 manifest 里带目标路径，回滚优先把文件/目录原路移回（移不动才回落到「写回源端 + 删目标」），不会在目标端留一份重复；回落时只要源端写回成功就算这条已复原，删目标只是善后——目标已不在（ENOENT：重复回滚、别处已清）才忽略，因此改名/移动条目在重复回滚时不会二次报错（本回合只含改名/移动条目时，连点两次第二次仍 `ok: true`；含新建文件的回合第二次回滚会因文件已删而 `ok: false`）；删目标因其它原因失败（如权限被拒）则如实计入 `errors`，本次回滚返回 `ok: false`。回滚按 manifest 逆序撤销（LIFO，后发生的改动先回退），「移走后又改写目标」这类同回合叠加改动才能一并回到回合开始的样子。回滚结果的 `alsoChangedBy` 如实列出这一轮改过、同一会话里另有回合也改过的文件（含移动的目标端）及那些回合的 id：回滚把文件恢复成这一轮第一次改动前的内容，那些回合在这之后的改动会一并被撤掉；在这一轮开始前就已结束的回合不算，已提交的与还在跑的回合都算，结束与开始落在同一毫秒、分不出先后的按算处理。回滚照常执行，这只是提示。内容去重按路径，但改名与移动不受它吞噬：同一回合里「先写入或改写某文件、再把它移走」时，移动仍会补记一条不带备份的条目（内容已由更早的条目备份，不重复存一份），逆序回滚先由它把文件从目标端移回源端，再由更早的写入条目恢复原文或删除新建文件，两端都不留残留。两种回滚经 `checkpoint` 服务的 `rollback` / `rollbackWithChat` 提供，会话服务的 `turn/rewind` 调它们，按发起回滚的那条连接（入口平台与身份）经触及服务签发凭据；检查点经这张凭据开的本机文件视图写回，按凭据此刻的判定，写不了的（如会话改成关闭本机读写的档位之后）如实计入 `errors`，触及不在或存储没有本机文件视图时每一条都计入 `errors`、文件不动；`rollbackWithChat` 在回滚文件后按 manifest 记录的消息时间戳删除本轮对话消息（删之前按这些时间戳经 `getMessagesBySessionRange` 逐条读出要删的各条，结果的 `removedMessages` 交出它们；提交时没取到这一轮的消息的报 `chatDeleted: false` 并写明原因），并发出 `memory:messages-deleted` 事件，由 `plugin-memory-vector` 清理对应向量条目。提交时只记属于这一轮的消息：这一轮收下的各条输入（开轮的与插进来的，取 `agent:turn:before` 的 `inputs` 上各条 `archived` 的时间戳与输入上的 `recordedAt`（一到就记下的那一条的，补成最终的样子时写失败了的输入没有 `archived`，历史里照样有它），不看时间窗：群里一到就记的输入不带回合 id，记下的时刻也可能早于这一轮开始），以及这一轮开始之后（从开始时的墙钟放宽 200 毫秒读到末尾，不截到结束时：存档按会话错开时间戳，这个会话存着的最后一条晚于此刻时，如重启之前墙钟偏快、重启之后被校回，这一轮写下的各条都排在它后面、晚于结束时的墙钟）元数据的回合 id（`TurnId`）是这一轮的（工具调用组、回复，子任务自动完成时合成的回报，带回合 id 的出站记录与投递失败记录，经工具发出的附件与它的投递失败记录也带它；IM 房间以外的会话里的输入与带来源的注入进了这一轮才记，同样带）。这一轮进行期间同一会话里别人的消息（被触发判定或流控吞掉、影子归档的，排着等下一轮的）与之前之后别的回合的产出不记，回滚时不连带删掉；经消息存档写下的各条时间戳各不相同，按时间戳删不会连带别的消息。列出回合或读取 manifest 失败时，除目标不存在外都记一条 warn（带 URI 与原因），如 storage 暂不可用、权限被拒或 manifest 损坏；每次回滚都要读这个会话的全部清单，因此同一 URI 同一原因的失败只记第一次，读取恢复（或确认不存在）之后再失败才再记；读不出的回合不算在内，对它回滚仍报「checkpoint 不存在」。

服务的 `changes` 列出一个会话改过的路径：读这个会话全部的 manifest（读不出的回合不算在内，同上记 warn），再加上还在跑的与提交途中（清单还没写完）的回合的清单（会话管理记下一轮结束、客户端据此重取时，这一轮的清单可能还没落盘），按回合开始的时刻排，每个路径取最早的一条（改名按目标路径认；同一回合里先写入某文件、再把它移走的，源路径列的是那次写入，目标路径列的是补记的不带备份的移动条目，`original()` 为 `undefined`）。`original()` 读的是那一条的备份：新建的为 `null`，没有备份的（超过 `maxFileSize`、改动前读不出、目录级改动）为 `undefined`，备份已不在（如清理之后）时抛出。会话服务的「改动」（`changes/list`、`changes/file`）用它。

## 插件声明

```ts
definePlugin({
  name: '@aalis/plugin-checkpoint',
  subsystem: 'scheduler',
  uses: {
    storage,
    memory,
    contributions: optional(contributions),
    sessionManager: optional(sessionManager),
    authority: optional(authority),
    sessionFields: optional(sessionFields),
    document: optional(ownHostConfig),
    events,
    hooks,
    lifecycle,
    logger,
    config,
    provide,
  },
  apply: run,
})
```

## 配置

配置项由 `configSchema` 声明，不传时取表中默认值。

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `rootDir` | string | `'data:/checkpoints'` | 存储目录：检查点的存放位置，填存储地址（storage URI），默认 data:/checkpoints。 |
| `maxFileSize` | number | `10485760` | 单文件大小上限（字节）：超过此大小的文件不做内容快照，只记为跳过。 |
| `keepSessions` | number | `20` | 保留的会话数：最多保留多少个会话的检查点，每次提交回合后超出的删去最早的。设为 0 不限。 |
| `keepTurns` | number | `200` | 每个会话保留的回合数：每个会话最多保留这么多轮的检查点，超出时删去最早的几轮（连同备份），只能回滚最近这么多轮；只有对话的回合也算一轮。设为 0 不限。 |
| `coverage` | select | `'ownerOnly'` | 记检查点的会话：`off` 不记，`ownerOnly` 按受众（只有你时记），`all` 记；可按会话设，见下文 |

`rootDir` 的显式错误类型或非 storage URI 会在插件注册服务前拒绝；留空仍取默认目录。检查点的内容块（blob）与清单（manifest）都写在这里，跳过快照的文件在清单里记为 `skipped`。`keepSessions` 按 `rootDir` 下的会话目录数算，超出时删最早的几个目录。

`coverage` 是可按会话覆盖的字段（[api-session-settings](../api/api-session-settings.md)，只有 owner 能改），各种会话都适用：全局层是这里的插件配置，另可按平台档、平台类型档、场所与单个会话设，每一轮按会话现读，改了不重载插件。选项在哪一层读都是字面意思：在某个群的场所层选「记」，就是这个群记。会话设置不在场时只取插件配置里的值。

按受众（默认）看会话的房间类别（[api-session-manager](../api/api-session-manager.md) 的 `roomClass`，子会话取根会话的），为 `owner-only` 才记：WebUI 与终端的会话、owner 自己的 IM 私聊记，群与别人的私聊不记。按会话判，不看这一轮从哪个入口进来：owner 从 WebUI 发进群的那一轮也不记。owner 判定取权限服务的 `isOwner`，权限服务不在时没有人是 owner（owner 的 IM 私聊不记，WebUI 与终端的会话照记）；会话管理不在时判不出房间类别，一律不记。

## 相关

- 存储服务与 URI 语法：[services/storage.md](../services/storage.md)、[concepts/storage-uri-grammar.md](../concepts/storage-uri-grammar.md)
- 记忆服务（对话回滚依赖）：[services/memory.md](../services/memory.md)
- 会话服务（回滚的入口 `turn/rewind`，改过的文件 `changes/list`、`changes/file`）：[plugin-session-server.md](./plugin-session-server.md)

## 拆卸顺序

`storage` 与 `memory` 声明为 required，不只是因为快照与清单要经 storage 落盘、提交一轮时要向 memory 取这一轮消息的时间戳（连对话回滚按它删消息），更是为了关闭的先后。关闭的先后只看 required：本插件关完，它们的提供者才开始关；单独禁用或热重载 storage 或 memory 而没有别的提供者时，本插件随之被定下要关，先关完。因此拆卸时提交还在跑的回合（`flushAll()`）总能调 `storage.use.writeFile`，也取得到这一轮的消息时间戳。提交放在 `lifecycle.use.onDispose`：清理执行时 `agent:turn:before` 上的中间件已撤回，不再有新的回合进来，提交一次就是全部。
