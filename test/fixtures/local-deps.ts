import { resolve } from 'node:path';
import type { ReachCredential, ReachService } from '../../packages/api-reach/src/index.js';
import type { LocalFiles } from '../../packages/api-storage/src/index.js';
import type { LocalDeps } from '../../packages/plugin-tool-system/src/tools/local.js';

/**
 * 直接调系统工具插件碰本机的工具（文件工具、cd、cwd、exec 与下载）时交给它们的依赖替身：触及每次签发一张凭据，主目录是
 * home，当前目录是替身里记着的（cd 写，没写过时是 home），交来的目标一律放行（不经调用上下文的取用判定）；存储的本机文件视图
 * 是 files。
 * 判定与真实路径要真栈的，照 file-tools-reach 起真的触及与本地存储
 */
export function localDeps(home: string, files: Partial<LocalFiles> = {}): LocalDeps {
  const dirs = new Map<string, string>();
  const forCall = async ({ sessionId }: { sessionId: string }) => {
    const cwd = dirs.get(sessionId) ?? home;
    return {
      home,
      cwd,
      at: (input: string | undefined) => resolve(cwd, input || '.'),
      require: async () => ({ allowed: true }),
    } as unknown as ReachCredential;
  };
  return {
    reach: { forCall } as unknown as ReachService,
    sessions: { setCurrentDir: async (id, dir) => void dirs.set(id, dir) },
    storage: { local: () => files as LocalFiles },
  };
}
