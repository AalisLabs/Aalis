/**
 * 碰本机的工具共用的一次调用：触及按这次调用签发凭据，当前目录取会话字段（没有时是场所的主目录），模型给的路径接在当前目录后；
 * 文件工具与 cd 把要碰的全部目标一起交判定，过了经存储开本机文件视图
 */

import { resolve, sep } from 'node:path';
import type { ReachCredential, ReachRequest, ReachService } from '@aalis/api-reach';
import type { SessionManagerService } from '@aalis/api-session-manager';
import type { LocalFiles, StorageService } from '@aalis/api-storage';
import type { ToolCallContext } from '@aalis/api-tools';

export interface LocalDeps {
  reach: ReachService;
  sessions: Pick<SessionManagerService, 'getSession' | 'setCurrentDir'>;
  storage: StorageService;
}

interface LocalCall {
  readonly credential: ReachCredential;
  /** 当前目录：会话字段，没有时是场所的主目录；签发时没有本地效果的没有 */
  readonly cwd: string | undefined;
  /** 模型给的路径取绝对路径：相对的接在当前目录后，没给的就是当前目录 */
  at(input: string | undefined): string;
  /** 这次调用要碰的全部目标一起交判定（经调用上下文的取用判定出卡），过了开本机文件视图；不许时抛错，消息是回给模型的话 */
  open(requests: readonly ReachRequest[]): Promise<LocalFiles>;
}

export async function localCall(deps: LocalDeps, ctx: ToolCallContext): Promise<LocalCall> {
  // 入口平台缺省时与执行器交给守卫的写法相同：守卫按它读的档位与这里签发的一致
  const credential = await deps.reach.forCall({ ...ctx, platform: ctx.platform ?? 'unknown' });
  const cwd = credential.home && (deps.sessions.getSession(ctx.sessionId)?.currentDir ?? credential.home);
  return {
    credential,
    cwd,
    // 没有本地效果时没有当前目录，接在根上：判定一律拒，路径只写进回话
    at: input => resolve(cwd ?? sep, input || '.'),
    async open(requests) {
      const verdict = await credential.require(requests, ctx.approveFor);
      if (!verdict.allowed) throw new Error(verdict.message);
      const files = deps.storage.local?.(credential);
      if (!files) throw new Error('存储没有本机文件视图');
      return files;
    },
  };
}
