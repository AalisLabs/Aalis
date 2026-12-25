# api-checkpoint — 回合检查点契约

**包名**：`@aalis/api-checkpoint`  
**源码**：`packages/api-checkpoint/src/index.ts`  
**实现**：`@aalis/plugin-checkpoint`

## 概述

一轮对话里经存储的本机文件视图（[api-storage](./api-storage.md#本机文件视图) 的 `LocalFiles`，文件工具用它）做的写入、删除与移动，在改动发生前备份原内容，事后可以按回合回滚。路径都是真实路径。本包定义服务描述符 `checkpoint`（服务名 `checkpoint`）、服务接口 `CheckpointService` 与回滚结果的类型，不含实现。

两类使用方：

- **存储的本机文件视图**在每次改动前探测本服务，在场就调 `beforeMutate` 留一次快照机会；存储地址的各方法不交检查点。`@aalis/plugin-storage-local` 经 `services.use.get(checkpoint)` 动态查它，不写进 `uses`：checkpoint 自己要用存储，写进 `uses` 会让两者互为依赖。
- **会话服务**读这个会话能回滚的回合（`turns`，变了时有 `checkpoint:changed`，推成会话协议的 `rewind` 条目），按回合回滚与撤销回滚（会话协议的 `turn/rewind`、`turn/rewind/undo`，见 [api-session-protocol](./api-session-protocol.md)），从某一轮回滚到会话末尾与撤销这次回滚（会话协议的 `turn/rewind/preview`，`turn/rewind` 带 `expectedRevision`、`turn/rewind/undo` 带 `rangeId`），列出会话改过的文件与改动前的内容（会话协议的 `changes/list`、`changes/file`）。

回合 id 与 agent 的回合 id 相同（见 [api-agent](./api-agent.md#回合-id)），调用方可以直接拿 `agent:turn:after`、`outbound:stream` 等带的 `turnId` 去回滚那一轮。

## 服务接口

```ts
interface CheckpointService {
  /** 形状见 api-storage 的 MutationRecorder */
  beforeMutate: MutationRecorder;
  rollback(
    sessionId: string,
    turnId: string,
    scope: RollbackScope,
    credential?: ReachCredential,
  ): Promise<RollbackResult>;
  undoRollback(sessionId: string, turnId: string, credential?: ReachCredential): Promise<RollbackResult>;
  previewRange(sessionId: string, targetTurnId: string, scope: RollbackScope): Promise<RangePreview>;
  rollbackRange(
    sessionId: string,
    targetTurnId: string,
    scope: RollbackScope,
    expectedRevision: string,
    credential?: ReachCredential,
  ): Promise<RangeRollbackResult>;
  undoRange(sessionId: string, rangeId: string, credential?: ReachCredential): Promise<RangeRollbackResult>;
  turns(sessionId: string): Promise<CheckpointTurn[]>;
  changes(sessionId: string): Promise<CheckpointChange[]>;
}

/** code 只回滚文件，chat 只删这一轮的对话消息与向量条目，code-and-chat 两样都做 */
type RollbackScope = 'code' | 'chat' | 'code-and-chat';
```

- `beforeMutate`：本机文件视图每次改动前都调它（没另给记录方的，见 [api-storage](./api-storage.md#本机文件视图)），写入不在任何一轮里时直接返回，不读原文件。改动记进调用所在的那一轮：几轮同时在跑时（不同会话的回合并发），按写入发生在哪一轮的异步上下文里归属。同一个文件在一轮里只备份最早的原内容：记过它原样的（这一轮新建的、备份过的），再写不另记，移走、删掉的沿用那份备份；它移走、删掉，或从文件换成了目录（反过来也一样）之后，那个路径上再有的是另一样，照新的记（写入不存在的路径就是新建）。记下的先后要就是做的先后：同一路径与上下级路径上的改动，视图做完一次、报过了再交下一次。`files` 是存储为这次改动给的只读者（`MutationReader`）：`lstat` 与 `createReadStream` 的读法同 [api-storage](./api-storage.md#本机文件视图) 的本机文件视图 `LocalFiles`，这次要改的路径与它下面的不按凭据的读许可。原内容经它读：先 `lstat` 看种类、大小与权限位，超过大小上限的不读内容；检查点经它核对记过的东西还在不在原来记的地方，不在的挪去了哪里（`lstat` 交回的 `path`、`id`、`birthtime` 与 `nlink`），这一轮结束时也经它按流读改过的路径，记下回滚前要比的样子；`lstat` 抛 `code` 为 `ENOENT` 的错是不存在，别的读取失败不当成不存在，否则回合前就存在的文件会被记成本轮新建、回滚时被删掉。op 为 `mkdir` 是视图要新建这个目录（此刻不存在），写入、移动顺带建的上级目录要新建的每一级各调一次、从上往下，回滚时目录已空才删；op 为 `rmdir` 是删一个空目录，回滚时建回来。op 为 `rename` 时必给 `toPath`（改动后的目标路径），别的 op 不给。目录（删除连同其下）与符号链接（动的是链接本身）不备份内容：删掉的回滚不恢复、计入 `errors`；移走的回滚时移回，回不到原样的（移走之后没了、改过，原处又有了盖不得的）计入 `errors`；这一轮自己建的没了就是回去了，不计入。交回报这次改动怎样了的函数，做没做成视图都要调它一次，在做下一件有先后关系的改动之前：做完了的报 `done`；没做成、确知 `path` 与 `toPath` 都没动过的报 `undone`，这一轮就当没有过这次改动：回滚不碰，`changes` 不列，之后在同一路径上的改动照没有过它记（报成做完了的话，回滚会去撤一次没发生的改动：没占住目标的新建会删掉别人写成的文件，没有备份的还会挡住范围回滚）；没做成、可能已经动了一部分的（目录删到一半）报 `partial`，记录照留，还在的照样撤。视图等它交回的 Promise 完了，才算这次改动做完。这一轮收尾时等记下了的各件都报过，才看各处的样子：不报的话，这一轮一直收不了尾。不记的（不在一轮里、不记的路径）交回 `undefined`。
- `rollback`：按 `scope` 回滚文件、删这一轮的对话，或两样都做（先文件后对话）。回滚文件时，这一轮结束之后又被改过的路径不动、列进 `conflicts`，别的路径照样撤，不分是谁改的（别的会话、回合之外、命令、转到后台的调用）。经 `credential`（[api-reach](./api-reach.md) 的触及凭据）开的本机文件视图比与写回，按凭据此刻的判定：写不了、读不出的如实报进 `errors`，会话改成关闭本机读写的档位之后就回滚不了。没给凭据、或存储没有本机文件视图时，每一条都报进 `errors`，文件不动。会话服务按发起回滚的那条连接（入口平台与身份）经触及服务签发凭据。删对话按这一轮记下的消息时间戳删除这一轮的对话消息，并发出 `memory:messages-deleted` 与 `history:changed`。记下的只是属于这一轮的消息：这一轮收下的各条输入与元数据的回合 id 是这一轮的（参考实现的判法见 [plugin-checkpoint](../plugins/plugin-checkpoint.md)），同一时间段里别的回合与别人的消息不删。回滚过文件、还没撤销的一轮不能再回滚文件（含 `code-and-chat`），只删对话照常；一个会话的回滚与撤销（一轮的与范围的）同一时刻只跑一个。这两种情形结果里只有一条整轮的错误，什么都不做。
- `undoRollback`：撤销这一轮上一次回滚对文件做的改动；有一时写不成、读不出的（计入 `errors`）留着，修好之后可以再撤销一次，别的不能再撤销。上一次回滚之后又被改过的路径同样不动、列进 `conflicts`，放回去的地方有了别的东西的计入 `errors`，这两种不留着，凭据同 `rollback`。删掉的消息不恢复。没有可撤销的回滚时结果里只有一条整轮的错误。它回滚之前就有、又与它动过同一处的各轮，回滚没回滚要都与它刚回滚完时一样，不一样的什么都不动：结果里一条整轮的错误写明先动哪一轮，`blockedBy` 带上那一轮与先做什么，照着做了再撤；要先动的有几轮的，一次写明一轮。没动过同一处的几轮互不相干，先撤哪一轮都行。
- `previewRange`：范围回滚的预览。这一段是会话历史里从目标回合的第一条消息起到末尾的全部消息，牵涉的回合是这一段里的消息所属的回合，加上目标回合开始之后改过文件的回合。交回 `RangePreview`（见下）：执行时要原样交回的修订号、牵涉的回合、文件数、消息数与能不能执行。目标回合没有记下消息、它的消息已不在历史里时抛错。
- `rollbackRange`：回滚预览的那一段。`expectedRevision` 是预览给的 `revision`：此刻的预览不完整或修订号对不上（预览之后历史、清单变了）时什么都不做，结果里只有一条整轮的错误。牵涉的回合里文件已经回滚过、还没撤销的，不再动它的文件。动手之前先存下恢复记录，结果的 `rangeId` 指着它，存不下就不动手。`scope` 同 `rollback`：文件按回合从新到旧回滚，比与写回同 `rollback`；对话先把各项会话状态（见下文「会话状态」）写回目标回合开始时的值，再删掉这一段的全部消息，并发出 `memory:messages-deleted` 与 `history:changed`；文件回滚有错误或冲突、回滚期间历史变了、有状态写不回、或检查点正在关时不删。这个会话的别的回滚与撤销（一轮的与范围的）正在跑时回错误。
- `undoRange`：撤销一次范围回滚，`rangeId` 是 `rollbackRange` 交回的。先把删掉的消息照原样（时间戳与内容）放回，把会话状态写回回滚之前的值，再把这次回滚了文件的回合按 `undoRollback` 撤销，从最晚回滚的一轮撤起，都做完就删掉恢复记录，不能再撤销。有一轮没做成、能再撤销的就停在那里，恢复记录留着，再撤销时只接着撤文件；消息、状态放不回的不动文件，恢复记录同样留着，再撤销时已放回的消息不重复放。恢复记录还留着的，结果带 `rangeId`。每次放回了消息都发 `memory:messages-inserted`（[api-memory](./api-memory.md#记忆变更事件)），带这次放回的各条的时间戳。回滚之后会话历史另有变动（上一次撤销被打断前已放回的不算）、恢复记录不在（撤销过、会话清掉了、它牵涉的回合被淘汰）、记下的会话状态有一项此刻没有登记、文件被这一段以外的一轮挡着（`blockedBy`）时什么都不做，结果里只有一条整轮的错误；后两种，登记回来、照写明的先动了那一轮之后可以再撤销。
- `turns`：这个会话里有检查点的回合（`CheckpointTurn`，见下），按开始的时刻新到旧；没有检查点的（不记的会话、清理掉的、没改文件也没记下对话的）不在里面。客户端据此只给列出的回合出回滚入口：改过文件的能回滚文件，记下了对话的能删对话，文件回滚过、还没撤销的能撤销、不能再回滚文件。变了时（提交了回合、检查点途中停下过的一轮收尾了、回滚了文件、撤销了、清理了）发 `checkpoint:changed`（见「事件」）。
- `changes`：这个会话保留着的回合（含结束了、清单还在落盘的）与还在跑的回合里改过的路径，每个路径一条（`CheckpointChange`，见下）。回合按开始的时刻排、回合里按改动的先后，每个路径取最早的一次，改名按目标路径算。回滚不删记录，回滚过的照列。会话服务据此列出改过的文件、取改动前的内容。

读取清单与清理检查点是实现自己的事（plugin-checkpoint 的 `memory:clear` 中间件），不在契约里。

## 类型

```ts
interface RollbackResult {
  /** errors 为空 */
  ok: boolean;
  /** 移回了、写回了的，本来就是原样的不算 */
  restored: string[];
  deleted: string[];
  /** path 为空串的是整轮的（没有这一轮的检查点、对话没删成） */
  errors: Array<{ path: string; reason: string | TextRef }>;
  /** 这一轮（撤销时：上一次回滚）之后又被改过、所以没有动的路径。不算错误 */
  conflicts: string[];
  /** 撤销被另一轮挡着、什么都没动：先撤销它的回滚（undo），或先回滚它的文件（rollback），再来撤销。原因同时在 errors 里 */
  blockedBy?: { turnId: string; first: 'undo' | 'rollback' };
  /** 从记忆里删掉的消息条数；不删对话时为 0 */
  deletedMessages: number;
  /** 这次删掉的各条，删之前的样子，按时间先后；没删成、没有要删的为空 */
  removedMessages: Message[];
}

interface RangePreview {
  /** 这一段历史与这个会话各回合清单此刻的指纹：执行时原样交回，变了就不执行 */
  revision: string;
  /** 牵涉的回合，按开始的先后：有消息在这一段里的，与目标回合及之后改过文件的；没有检查点的接在最后 */
  turnIds: string[];
  /** 牵涉的回合改过的路径数（改名按目标路径算） */
  fileCount: number;
  /** 这一段的消息条数 */
  messageCount: number;
  /** 能执行，条件见下 */
  complete: boolean;
}

interface RangeRollbackResult extends RollbackResult {
  /** errors 与 conflicts 都为空 */
  ok: boolean;
  /** 恢复记录的 id，交给 undoRange；没存下恢复记录（动手之前就停下了）的没有 */
  rangeId?: string;
  /** 牵涉的回合 */
  turnIds: string[];
  /** 这一段删掉的里目标回合的各条 */
  removedMessages: Message[];
}

interface CheckpointTurn {
  turnId: string;
  /** 这一轮经本机文件视图改过文件（含回滚不了的条目） */
  files: boolean;
  /** 这一轮记下了对话消息 */
  chat: boolean;
  /** 这一轮的文件回滚过、还没撤销：能撤销，不能再回滚文件 */
  undo: boolean;
}

interface CheckpointChange {
  /** 改动前的真实路径 */
  path: string;
  /** write 是覆盖已有的，write-new 是新建，delete 是删除，rename 是改名或移动 */
  action: 'write' | 'write-new' | 'delete' | 'rename';
  /** rename 的目标路径；别的动作没有 */
  toPath?: string;
  /** 改动前的内容：null 是改动前不存在，undefined 是没留备份（超过大小上限、读不出、是目录或链接）；备份读不出时抛出 */
  original(): Promise<Uint8Array | null | undefined>;
}
```

`removedMessages` 交出删掉的各条：会话服务据此把那一轮 owner 发的话放回输入框（进一轮之前就记下的输入不带回合 id，客户端按回合认不出）。参考实现删之前按记下的时间戳逐条读出它们（记忆的 `getMessagesBySessionRange`，每次只取一个时间戳，不受按整段时间读的条数上限截断）。提交这一轮时没取到它的消息（抓取被拒、提供者撤回了登记）的，`errors` 里写明原因；这一轮本来就没有消息的，删了 0 条，不算错。范围回滚的 `removedMessages` 只有目标回合的各条（按它清单里的时间戳认），这一段里别的回合的不在内。

`conflicts` 的判法：这一轮结束时记下回滚要动的每个文件与移动两端的样子（不存在、目录、链接指到哪里，或文件的大小与内容的 SHA-256；改过的文件随后跟着目录移走了的，记它现在的位置，目录移走之后才改的，也记它要写回的位置），回滚前逐个比，不同的不动，牵涉它的移动也不撤（目录或文件因此没回去的计入 `errors`）；没记下的（记的时候读不出）按不同处理，比的时候读不出的原因进 `errors`，同样不动。回滚做到一半时又被改过的也一样：动到每一处之前再看一眼，不同了就不动、列进 `conflicts`。回滚把改了的文件改动连同回滚完的样子记下，撤销按同一规则比这份样子；回滚动过之后、整次回滚做完之前又有人动过的，撤销时也算又被改过。冲突不算错误，`ok` 只看 `errors`。

范围回滚的结果 `RangeRollbackResult` 另算：`ok` 要 `errors` 与 `conflicts` 都为空。范围回滚要回到目标回合之前的样子，文件有冲突时对话不删，这一段没有回滚完；撤销同样，有冲突的文件没有回到回滚之前。

`RangePreview.complete` 为真要同时满足：牵涉的回合都有检查点，记下了这一轮的消息，回滚文件的（`scope` 不是 `chat`）另要没有跳过备份的条目（东西还在、只是原处又有了别的不算：执行时放不回去的如实报进 `errors`，对话不删）、没有记不下的改动（一轮途中检查点停下过，之后这一轮还有工具在做），上一次单独回滚也没留下没做成的；这个会话没有回合在跑；这一段开头那一毫秒只有目标回合的消息（同一毫秒里有更早的或别的回合的消息时分不清从哪里截）。删对话的（`scope` 不是 `code`）另要目标回合开始时的会话状态都记下了。

## 会话状态

不在消息里、却进下一次请求的会话状态（压缩摘要、待办、加载着的技能……），由存着它的插件经贡献点 `checkpoint:state` 交一份读写，回滚对话时跟着回去：

```ts
interface CheckpointState {
  /** 局部键，登记时冠以激活 id 成全局键，记下的值按全局键认 */
  id: string;
  /** 从消息算出来的（压缩摘要）：删掉一轮的消息，它就得退回到没算进那一轮的时候 */
  derived?: boolean;
  /** 这个会话此刻的值，是 JSON 值；没有时为 undefined。抛错时这一轮之后不能范围回滚对话 */
  read(sessionId: string): unknown;
  /** 换成 value：read 交回过的一个值，经 JSON 存取过；那一轮还没登记这一项的是 undefined。抛错时消息不删 */
  write(sessionId: string, value: unknown): void | Promise<void>;
}
```

检查点在每轮开始与结束时各读一遍全部的项，回滚对话时在删消息之前写回：

- 范围回滚写回目标回合开始时的值，撤销时写回回滚之前的值。
- 只回滚一轮（`rollback`）时与文件同一规则：这一轮改过、之后没再变的写回这一轮开始时的值，别的不动；`derived` 的可能算进了这一轮的消息，总是写回。提交这一轮时没记下会话状态的只删消息。
- 回滚时不在场的登记方跳过，之后撤销这次回滚时也不写它。

## 事件

本包经 `declare module '@aalis/api-events'` 声明：

| 事件 | 负载 | 何时 |
|---|---|---|
| `checkpoint:changed` | `{ sessionId?: string }` | 这个会话能回滚的回合（`turns`）变了：提交了回合（连同这次淘汰的旧回合）、检查点途中停下过的一轮收尾了、回滚了文件、撤销了、清理了这个会话。不带 `sessionId` 是哪个会话都可能变了：全部清掉、按会话数淘汰了别的会话 |

收到之后现取 `turns`，不从事件推算。负载带会话 id，工作流的 `event` 触发器不能订阅它（见 [plugin-subagent](../plugins/plugin-subagent.md#触发器)）。

## 使用

```ts
import type { UserIdentity } from '@aalis/api-authority';
import { checkpoint } from '@aalis/api-checkpoint';
import { reach } from '@aalis/api-reach';
import { definePlugin, optional } from '@aalis/core';

export default definePlugin({
  name: '@acme/plugin-example-rewind',
  uses: { checkpoint: optional(checkpoint), reach: optional(reach) },
  apply({ checkpoint, reach }) {
    async function rewind(sessionId: string, turnId: string, who: UserIdentity) {
      // 写回按发起回滚的人在这个会话此刻能改的范围
      const credential = reach.present
        ? await reach.use.forCall({ sessionId, platform: who.platform, people: [who] })
        : undefined;
      const result = await checkpoint.use.rollback(sessionId, turnId, 'code', credential);
      for (const path of result.conflicts) {
        // 告诉用户：path 在这一轮之后又被改过，回滚没有动它
      }
      // 反悔时撤销这次回滚对文件做的改动：checkpoint.use.undoRollback(sessionId, turnId, credential)
      return result;
    }
  },
});
```

## 实现者列表

- [@aalis/plugin-checkpoint](../plugins/plugin-checkpoint.md)：回合边界、不记录的范围、回滚细节与配置见插件页
