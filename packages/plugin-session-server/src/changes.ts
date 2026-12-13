// ════════════════════════════════════════════════════════════
// 改动：这个会话经文件工具改过的文件（检查点记下的）与一个文件改动前后的差异。改动前的内容取检查点的备份；现在的内容经这条
// 连接的身份签的触及凭据开本机文件视图读（同 turn/rewind 的写回），读不了的照实写明原因。客户端打开时取、一轮结束时重取，
// 这里不推送。
// ════════════════════════════════════════════════════════════

import type { CheckpointChange, CheckpointService } from '@aalis/api-checkpoint';
import type { ReachService } from '@aalis/api-reach';
import type { SessionInfo } from '@aalis/api-session-manager';
import type { SessionMethodResult } from '@aalis/api-session-protocol';
import { type BoundStorage, isStorageNotFound } from '@aalis/api-storage';
import type { ServiceSelection } from '@aalis/core';
import { type TextRef, textOf } from '@aalis/schema-i18n';
import { failure, type MethodHandlers } from './connection.js';
import { fileHunks } from './diff.js';
import { t } from './texts.js';

interface ChangesDeps {
  checkpoint: ServiceSelection<CheckpointService>;
  reach: ServiceSelection<ReachService>;
  storage: Pick<BoundStorage, 'local'>;
  requireSession(id: string): SessionInfo;
}

/** 文件的状态按它最早的一次改动 */
const STATUS = { write: 'modified', 'write-new': 'added', delete: 'deleted', rename: 'renamed' } as const;

/** 改动之后的位置：改名的是目标路径 */
const pathOf = (change: CheckpointChange) => change.toPath ?? change.path;

/**
 * 现在的内容超过这么多 MB 就不读：文件可能在检查点记下之后被命令写大（改动前的一侧另有检查点备份的大小上限），整份读进内存、
 * 求差异再交给客户端都太重
 */
const MAX_CURRENT_MB = 10;

/** 认 BOM、不吞掉它：只差 BOM 的两份内容照样有差异 */
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** 内容的文字；含 NUL 或不是合法 UTF-8 的没有（按二进制） */
function decode(data: Buffer): string | undefined {
  if (data.includes(0)) return undefined;
  try {
    return UTF8.decode(data);
  } catch {
    return undefined;
  }
}

const unavailable = (reason: string | TextRef) => ({ kind: 'unavailable', reason }) as const;

export function createChanges(deps: ChangesDeps) {
  /** 这个会话的改动；没有检查点服务回 unsupported */
  async function changesOf(sessionId: string): Promise<CheckpointChange[]> {
    deps.requireSession(sessionId);
    if (!deps.checkpoint.present) throw failure('unsupported', t('noCheckpointForChanges'));
    return deps.checkpoint.use.changes(sessionId);
  }

  const handlers: Pick<MethodHandlers, 'changes/list' | 'changes/file'> = {
    'changes/list': async ({ sessionId }) => ({
      files: (await changesOf(sessionId)).map(change => ({
        path: pathOf(change),
        status: STATUS[change.action],
        ...(change.toPath === undefined ? {} : { from: change.path }),
      })),
    }),
    'changes/file': async ({ sessionId, path }, conn): Promise<SessionMethodResult<'changes/file'>> => {
      const change = (await changesOf(sessionId)).find(each => pathOf(each) === path);
      if (!change) throw failure('not-found', t('noChange', { path }));
      try {
        const before = await change.original();
        if (before === undefined) return unavailable(t('changeNoBackup'));
        const { identity } = conn.peer;
        const credential = deps.reach.present
          ? await deps.reach.use.forCall({ sessionId, platform: identity.platform, people: [identity] })
          : undefined;
        const files = credential && deps.storage.local(credential);
        if (!files) return unavailable(t('changeNoLocalFiles'));
        const size = await files.stat(path).then(
          stat => stat.size,
          (err: unknown) => {
            if (isStorageNotFound(err)) return undefined;
            throw err;
          },
        );
        if (size !== undefined && size > MAX_CURRENT_MB * 1024 * 1024) {
          return unavailable(t('changeFileTooLarge', { max: MAX_CURRENT_MB }));
        }
        const after = size === undefined ? null : Buffer.from(await files.readFile(path));
        const [old, now] = [before && decode(before), after && decode(after)];
        if (old === undefined || now === undefined) return { kind: 'binary' };
        const hunks = fileHunks(old ?? undefined, now ?? undefined);
        return hunks ? { kind: 'text', hunks } : unavailable(t('changeTooLarge'));
      } catch (err) {
        return unavailable(textOf(err));
      }
    },
  };
  return { handlers };
}
