import type { ReachCredential, ReachService } from '../../packages/api-reach/src/index.js';
import type { SessionInfo } from '../../packages/api-session-manager/src/index.js';
import type { LocalFiles, StorageService } from '../../packages/api-storage/src/index.js';
import type { LocalDeps } from '../../packages/plugin-tool-system/src/tools/local.js';

/**
 * 直接调系统工具插件碰本机的工具（文件工具、cd、cwd 与 exec）时交给它们的依赖替身：触及每次签发同一张凭据，主目录是 home，
 * 交来的目标一律放行（不经调用上下文的取用判定）；会话的当前目录记在替身里，cd 写、各工具读；存储的本机文件视图是 files。
 * 判定与真实路径要真栈的，照 file-tools-reach 起真的触及与本地存储
 */
export function localDeps(home: string, files: Partial<LocalFiles> = {}): LocalDeps {
  const credential = { home, require: async () => ({ allowed: true }) } as unknown as ReachCredential;
  const dirs = new Map<string, string>();
  return {
    reach: { forCall: async () => credential } as unknown as ReachService,
    sessions: {
      getSession: id => (dirs.has(id) ? ({ currentDir: dirs.get(id) } as SessionInfo) : undefined),
      setCurrentDir: async (id, dir) => void dirs.set(id, dir),
    },
    storage: { local: () => files as LocalFiles } as unknown as StorageService,
  };
}
