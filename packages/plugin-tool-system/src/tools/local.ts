/** 碰本机的工具（文件工具、cd、cwd、exec 与下载）的依赖，一次调用经 api-storage 的 localCall */

import type { ReachService } from '@aalis/api-reach';
import type { SessionManagerService } from '@aalis/api-session-manager';
import type { BoundStorage } from '@aalis/api-storage';

export interface LocalDeps {
  reach: ReachService;
  /** cd 写会话的当前目录 */
  sessions: Pick<SessionManagerService, 'setCurrentDir'>;
  storage: Pick<BoundStorage, 'local'>;
}
