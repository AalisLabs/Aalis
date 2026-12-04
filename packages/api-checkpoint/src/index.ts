/**
 * @aalis/api-checkpoint — 回合检查点契约
 *
 * 一轮对话里经存储的本机文件视图（api-storage 的 LocalFiles）做的写入、删除与移动，在改动发生前备份原内容，事后可以按回合
 * 回滚。路径都是真实路径。本包只有服务描述符 `checkpoint` 与对外类型。
 *
 * 两类使用方：
 * - 本机文件视图在每次改动前探测本服务，在场就调 `beforeMutate` 留一次快照机会；
 * - 会话服务按回合回滚（会话协议的 turn/rewind），列出会话改过的文件与改动前的内容（会话协议的 changes/list、changes/file）。
 */

import type { ReachCredential } from '@aalis/api-reach';
import type { LocalFiles } from '@aalis/api-storage';
import { defineService } from '@aalis/core';
import type { TextRef } from '@aalis/schema-i18n';
import type { Message } from '@aalis/schema-message';

export interface CheckpointService {
  /**
   * 本机文件视图即将改动 path（真实路径）时调用，是 op 执行前的一次性快照机会。改动记进调用所在的那一轮：
   * 同一会话里同时有几轮在跑时，按写入发生在哪一轮的异步上下文里归属，不在任何一轮里的改动不记。
   * 同一 path 在这一轮里已快照过就不再备份内容（保留最早的原始内容）；
   * 但 op='rename' 仍会补记一条不带备份的条目，否则「先改写再移走」的移动会整条丢失。
   * op='mkdir' 是视图要新建这个目录（此刻不存在）：自动建的上级目录要新建的每一级各调一次、从上往下，回滚时目录已空才删。
   * files 是这次改动所经的视图，原内容经它读：先 stat（不存在时抛 code 为 ENOENT 的错）看大小与权限位，超过大小上限的不读内容。
   * toPath 只对 op='rename' 有意义：改动后的目标路径，回滚时据它把文件原路移回
   * （缺省则退化为「只把原内容写回源路径」，目标端会留一份重复）。
   */
  beforeMutate(
    path: string,
    op: 'write' | 'delete' | 'rename' | 'mkdir',
    files: Pick<LocalFiles, 'stat' | 'readFile'>,
    toPath?: string,
  ): Promise<void>;
  /**
   * 回滚某回合（恢复、删除、移回）；回合 id 与 agent 的回合 id 相同。经这张凭据开的本机文件视图写回，按凭据此刻的判定：
   * 写不了的如实报进 errors。没给凭据、或存储没有本机文件视图时，每一条都报进 errors，文件不动
   */
  rollback(sessionId: string, turnId: string, credential?: ReachCredential): Promise<RollbackResult>;
  /** 回滚某回合（文件同 {@link rollback}），并删除这一轮的对话消息与对应的向量条目 */
  rollbackWithChat(sessionId: string, turnId: string, credential?: ReachCredential): Promise<RollbackWithChatResult>;
  /**
   * 这个会话保留着的回合（含结束了、清单还在落盘的）与还在跑的回合里改过的路径：回合按开始的时刻、回合里按改动的先后，每个
   * 路径取最早的一次（改名按目标路径算，没有目标路径的按源路径）。回滚不删记录，回滚过的照列
   */
  changes(sessionId: string): Promise<CheckpointChange[]>;
}

/** 一个路径最早的一次改动（{@link CheckpointService.changes}） */
export interface CheckpointChange {
  /** 改动前的真实路径 */
  path: string;
  /** write 是覆盖已有的，write-new 是新建，delete 是删除，rename 是改名或移动 */
  action: 'write' | 'write-new' | 'delete' | 'rename';
  /** rename 的目标路径；存储实现没给时没有 */
  toPath?: string;
  /** 改动前的内容：null 是改动前不存在，undefined 是没留备份（超过大小上限、读不出或是目录）；备份读不出时抛出 */
  original(): Promise<Buffer | null | undefined>;
}

export interface RollbackResult {
  ok: boolean;
  /** 恢复了的路径 */
  restored: string[];
  /** 删掉了的路径 */
  deleted: string[];
  /**
   * 没回滚成的文件与原因（path 为空串的是整轮的，如没有这一轮的检查点）：原因可以是文字对象（@aalis/schema-i18n），出口按读者
   * 语言渲染
   */
  errors: Array<{ path: string; reason: string | TextRef }>;
  /**
   * 这一轮改过、同一会话里另有回合也改过的文件（按这一轮清单里的顺序），以及那些回合的 id（按开始时间）。
   * 在这一轮开始前就已结束的回合不算：它们的改动早于这一轮的备份，回滚不会撤掉。
   * 回滚把文件恢复成这一轮第一次改动前的内容，那些回合在这之后做的改动会一并被撤掉。回滚照常执行，这里只是如实告知。
   */
  alsoChangedBy: Array<{ path: string; turnIds: string[] }>;
}

export interface RollbackWithChatResult extends RollbackResult {
  /** 实际从记忆里删除的消息条数 */
  deletedMessages: number;
  /**
   * 这次删掉的各条，删之前的样子，按时间先后（会话服务据此把那一轮 owner 发的话放回输入框）；没删成、没有要删的为空
   */
  removedMessages: Message[];
  /** 消息删除是否成功；失败时 errors 里也记有原因 */
  chatDeleted: boolean;
}

export const checkpoint = defineService<CheckpointService>('checkpoint');
