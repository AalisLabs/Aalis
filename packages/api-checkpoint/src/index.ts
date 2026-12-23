/**
 * @aalis/api-checkpoint — 回合检查点契约
 *
 * 一轮对话里经存储的本机文件视图（api-storage 的 LocalFiles）做的写入、删除与移动，在改动发生前备份原内容，事后可以按回合
 * 回滚。路径都是真实路径。本包只有服务描述符 `checkpoint`、贡献点 `checkpoint:state` 与对外类型。
 *
 * 两类使用方：
 * - 本机文件视图在每次改动前探测本服务，在场就调 `beforeMutate` 留一次快照机会；
 * - 会话服务读这个会话能回滚的回合（turns，变了时有 checkpoint:changed），按回合回滚与撤销回滚（会话协议的 turn/rewind、
 *   turn/rewind/undo），从某一轮回滚到会话末尾与撤销这次回滚（会话协议的 turn/rewind/preview，turn/rewind 带 expectedRevision、
 *   turn/rewind/undo 带 rangeId），列出会话改过的文件与改动前的内容（会话协议的 changes/list、changes/file）。
 *
 * 存着会话状态的插件向 `checkpoint:state` 交一份读写（{@link CheckpointState}），回滚对话时那些状态跟着回去。
 */

import type {} from '@aalis/api-contributions'; // declaration merging 锚点（下方 ContributionPointMap 增强）
import type {} from '@aalis/api-events'; // declaration merging 锚点（下方 EventMap 增强）
import type { ReachCredential } from '@aalis/api-reach';
import type { MutationRecorder } from '@aalis/api-storage';
import { defineService } from '@aalis/core';
import type { TextRef } from '@aalis/schema-i18n';
import type { Message } from '@aalis/schema-message';

/**
 * `checkpoint:state` 贡献点的 spec：不在消息里、却进下一次请求的会话状态（压缩摘要、待办、加载着的技能……），经
 * `contributions.contribute('checkpoint:state', spec)` 登记。检查点在每轮开始与结束时各读一遍，回滚对话时在删消息之前写回：
 * - 范围回滚写回目标回合开始时的值，撤销时写回回滚之前的值；
 * - 只回滚一轮时，这一轮改过、之后没再变的写回这一轮开始时的值，从消息算出来的（derived）总是写回。
 */
export interface CheckpointState {
  /** 局部键，登记时冠以激活 id 成全局键，记下的值按全局键认 */
  id: string;
  /** 从消息算出来的（压缩摘要）：删掉一轮的消息，它就得退回到没算进那一轮的时候 */
  derived?: boolean;
  /** 这个会话此刻的值，是 JSON 值；没有时为 undefined。抛错时这一轮之后不能范围回滚对话 */
  read(sessionId: string): unknown;
  /** 换成 value：read 交回过的一个值，经 JSON 存取过；那一轮还没登记这一项的是 undefined。抛错时消息不删 */
  write(sessionId: string, value: unknown): void | Promise<void>;
}

declare module '@aalis/api-contributions' {
  interface ContributionPointMap {
    'checkpoint:state': CheckpointState;
  }
}

export interface CheckpointService {
  /**
   * 范围回滚的预览：会话历史里从目标回合的第一条消息起到末尾的这一段，与它牵涉的回合（这一段里的消息所属的，与目标回合开始之后
   * 改过文件的）。目标回合没有记下消息、它的消息已不在历史里时抛错。执行时把交回的 revision 原样交给 {@link rollbackRange}
   */
  previewRange(sessionId: string, targetTurnId: string, scope: RollbackScope): Promise<RangePreview>;
  /**
   * 回滚预览的那一段：scope 同 {@link rollback}，文件按回合从新到旧回滚（比与写回同 {@link rollback}），对话先把各项会话状态
   * （{@link CheckpointState}）写回目标回合开始时的值，再删掉这一段的全部消息：压缩过的那部分原文随摘要退回而重新活跃。
   * 此刻的预览不完整或 revision 不等于 expectedRevision、回滚文件而牵涉的回合有只回滚了一部分的时什么都不做，结果里只有一条
   * 整轮的错误；文件整个回滚过、还没撤销的回合不再动它的文件。动手之前先存下恢复记录（结果的 rangeId）；文件回滚有错误或冲突、期间历史变了、有状态写不回时不删对话。这个会话
   * 的别的回滚与撤销（一轮的与范围的）正在跑时回错误
   */
  rollbackRange(
    sessionId: string,
    targetTurnId: string,
    scope: RollbackScope,
    expectedRevision: string,
    credential?: ReachCredential,
  ): Promise<RangeRollbackResult>;
  /**
   * 撤销一次范围回滚，rangeId 是 {@link rollbackRange} 交回的：先把删掉的消息照原样（时间戳与内容）放回，把会话状态写回回滚之前的值，再把
   * 这次回滚了文件的回合按 {@link undoRollback} 撤销，从最晚回滚的一轮撤起，都做完就删掉恢复记录。有一轮没做成、能再撤销的就停在那里；消息、
   * 状态放不回的不动文件。这两种恢复记录都留着，结果带 rangeId，再撤销时接着做。回滚之后会话历史另有变动（上一次撤销中断前已放回的不算）、
   * 恢复记录不在（撤销过、会话清掉了、它牵涉的回合被淘汰）、记下的会话状态有一项此刻没有登记（登记回来之后可以再撤销）、文件被这一段以外的
   * 一轮挡着（blockedBy，先动了那一轮之后可以再撤销）时什么都不做，结果里只有一条整轮的错误
   */
  undoRange(sessionId: string, rangeId: string, credential?: ReachCredential): Promise<RangeRollbackResult>;
  /**
   * 本机文件视图即将改动 path（真实路径）时调用（{@link MutationRecorder}），是 op 执行前的一次性快照机会。改动记进调用所在的那一轮：
   * 同一会话里同时有几轮在跑时，按写入发生在哪一轮的异步上下文里归属，不在任何一轮里的改动不记。
   * 同一个文件只备份最早的原始内容：记过它原样的（这一轮新建的、备份过的），再写不另记，移走、删掉的沿用那份备份。它移走、删掉，或从
   * 文件换成了目录（反过来也一样）之后，那个路径上再有的是另一样，照新的记（写入不存在的路径就是新建）。
   * 记下的先后要就是做的先后：同一路径与上下级路径上的改动，视图做完一次、报过了再交下一次。
   * 新建的目录回滚时已空才删，删掉的空目录回滚时建回来。
   * 原内容经 files 读：先看大小与权限位，超过大小上限的不读内容；这一轮结束时也经它按流读改过的路径，记下回滚前要比的样子。
   * 目录（删除连同其下）与符号链接（动的是链接本身）不备份内容：删掉的回滚不恢复、计入 errors；移走的回滚时移回，回不到原样的（移走之后
   * 没了、改过，原处又有了盖不得的）计入 errors。
   * 这一轮收尾时等各件都报过怎样了，才看各处的样子。报 undone 的，这一轮就当没有过这次改动（回滚不碰、changes 不列，之后在同一路径上的
   * 改动照没有过它记）；可能已经动了一部分（目录删到一半、原地写到一半）、报 partial 的，记录照留，还在的照样撤。不记的（不在一轮里、不记的路径）为 undefined
   */
  beforeMutate: MutationRecorder;
  /**
   * 回滚某回合；回合 id 与 agent 的回合 id 相同。回滚文件（恢复、删除、移回）时，要动的路径里这一轮结束之后又被改过的（不分是谁
   * 改的）不动、列进 conflicts，目录或文件因此没回去的计入 errors，别的路径照样撤；只是跟着移走的目录搬过去的、之后放进它或新建的
   * 目录里的，内容不动，不列；经这张凭据开的本机文件视图比与写回，按凭据此刻的判定：写不了、读不出的如实报进 errors。没给凭据、
   * 或存储没有本机文件视图时，每一条都报进 errors，文件不动。回滚过文件、还没撤销的一轮不能再回滚文件；一个会话的回滚与撤销同一
   * 时刻只跑一个。这两种情形结果里只有一条整轮的错误，什么都不做
   */
  rollback(
    sessionId: string,
    turnId: string,
    scope: RollbackScope,
    credential?: ReachCredential,
  ): Promise<RollbackResult>;
  /**
   * 撤销这一轮上一次回滚对文件做的改动；一时写不成、读不出的（进 errors）留着，可以再撤销一次。上一次回滚之后又被改过的路径不动、列进
   * conflicts，放回去的地方有了别的东西的进 errors，这两种不留着。凭据同 {@link rollback}。删掉的消息不恢复。
   * 它回滚之前就有、又与它动过同一处的各轮，回滚没回滚要都与它刚回滚完时一样，不一样的什么都不动，写明先动哪一轮（blockedBy）；没动过同一处
   * 的几轮先撤哪一轮都行
   */
  undoRollback(sessionId: string, turnId: string, credential?: ReachCredential): Promise<RollbackResult>;
  /**
   * 这个会话里有检查点的回合，按开始的时刻新到旧；没有检查点的（不记的会话、清理掉的、没有改动的）不在里面。变了时（提交回合、
   * 检查点途中停下过的一轮收尾、回滚了文件、撤销、清理）发 `checkpoint:changed`
   */
  turns(sessionId: string): Promise<CheckpointTurn[]>;
  /**
   * 这个会话保留着的回合（含结束了、清单还在落盘的）与还在跑的回合里改过的路径：回合按开始的时刻、回合里按改动的先后，每个
   * 路径取最早的一次（改名按目标路径算）。回滚不删记录，回滚过的照列
   */
  changes(sessionId: string): Promise<CheckpointChange[]>;
}

/** 范围回滚的预览（{@link CheckpointService.previewRange}） */
export interface RangePreview {
  /** 这一段历史与这个会话各回合清单此刻的指纹：执行时原样交回，变了就不执行 */
  revision: string;
  /** 牵涉的回合，按开始的先后：有消息在这一段里的，与目标回合及之后改过文件的；没有检查点的接在最后 */
  turnIds: string[];
  /** 牵涉的回合改过的路径数（改名按目标路径算） */
  fileCount: number;
  /** 这一段的消息条数 */
  messageCount: number;
  /**
   * 能执行：牵涉的回合都有检查点，记下了这一轮的消息（回滚文件的另要没有跳过备份的条目、没有记不下的改动，单独回滚过的都做成了；东西还在、
   * 只是原处又有了别的不算，执行时放不回去的如实报进 errors，对话不删）；这个会话没有回合在跑；这一段开头那一毫秒只有目标回合的消息。
   * 删对话的另要目标回合开始时的会话状态都记下了
   */
  complete: boolean;
}

/** 范围回滚与撤销的结果 */
export interface RangeRollbackResult extends RollbackResult {
  /** errors 与 conflicts 都为空：这一段整个回滚（或撤销）完了。冲突也算没做完：范围回滚的文件有冲突时不删对话 */
  ok: boolean;
  /**
   * 恢复记录的 id，交给 {@link CheckpointService.undoRange}；没存下恢复记录（动手之前就停下了）的没有。撤销没做完、恢复记录还留着的也带，
   * 可以再撤销
   */
  rangeId?: string;
  /** 牵涉的回合 */
  turnIds: string[];
  /** 这一段删掉的里目标回合的各条，删之前的样子，按时间先后；没删成的为空，撤销的也为空 */
  removedMessages: Message[];
}

/** 一轮检查点能回滚什么（{@link CheckpointService.turns} 的一项） */
export interface CheckpointTurn {
  turnId: string;
  /** 这一轮经本机文件视图改过文件（含回滚不了的条目） */
  files: boolean;
  /** 这一轮记下了对话消息 */
  chat: boolean;
  /** 这一轮的文件回滚过、还没撤销：能撤销，不能再回滚文件 */
  undo: boolean;
}

/** 一个路径最早的一次改动（{@link CheckpointService.changes}） */
export interface CheckpointChange {
  /** 改动前的真实路径 */
  path: string;
  /** write 是覆盖已有的，write-new 是新建，delete 是删除，rename 是改名或移动 */
  action: 'write' | 'write-new' | 'delete' | 'rename';
  /** rename 的目标路径；别的动作没有 */
  toPath?: string;
  /** 改动前的内容：null 是改动前不存在，undefined 是没留备份（超过大小上限、读不出、是目录或链接）；备份读不出时抛出 */
  original(): Promise<Uint8Array | null | undefined>;
}

/** 回滚的范围：code 只回滚文件，chat 只删这一轮的对话消息与向量条目，code-and-chat 两样都做 */
export type RollbackScope = 'code' | 'chat' | 'code-and-chat';

export interface RollbackResult {
  /** errors 为空 */
  ok: boolean;
  /** 恢复了的路径：移回了、写回了的，本来就是原样的不算 */
  restored: string[];
  /** 删掉了的路径 */
  deleted: string[];
  /**
   * 没回滚成的文件与原因（path 为空串的是整轮的，如没有这一轮的检查点）：原因可以是文字对象（@aalis/schema-i18n），出口按读者
   * 语言渲染
   */
  errors: Array<{ path: string; reason: string | TextRef }>;
  /** 这一轮（撤销时：上一次回滚）之后又被改过、所以没有动的路径。不算错误 */
  conflicts: string[];
  /**
   * 撤销被另一轮挡着、什么都没动：先撤销它的回滚（undo），或先回滚它的文件（rollback），再来撤销。原因同时在 errors 里。turnId 那一轮的对话
   * 可能已经删了
   */
  blockedBy?: { turnId: string; first: 'undo' | 'rollback' };
  /** 从记忆里删掉的消息条数；不删对话时为 0 */
  deletedMessages: number;
  /**
   * 这次删掉的各条，删之前的样子，按时间先后（会话服务据此把那一轮 owner 发的话放回输入框）；没删成、没有要删的为空
   */
  removedMessages: Message[];
}

declare module '@aalis/api-events' {
  interface EventMap {
    /** 这个会话能回滚的回合（turns）变了；不带 sessionId 是哪个会话都可能变了（全部清掉、淘汰了别的会话） */
    'checkpoint:changed': [payload: { sessionId?: string }];
  }
}

export const checkpoint = defineService<CheckpointService>('checkpoint');
