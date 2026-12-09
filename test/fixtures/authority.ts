import type { HostConfig } from '../../packages/api-host-config/src/index.js';
import type { StorageService } from '../../packages/api-storage/src/index.js';

// AuthorityManager 单测的两件：内存配置、无文件存储。

/** 内存 HostConfig：以 cfg 为初值，set 只改内存 */
export function mkConfig(cfg: Record<string, unknown> = {}): HostConfig {
  const store: Record<string, unknown> = { ...cfg };
  return {
    get: (k: string) => store[k],
    set: (k: string, v: unknown) => {
      store[k] = v;
    },
  } as unknown as HostConfig;
}

/** 无文件存储（load 按文件不存在→空表；save no-op）。测试用 setUserLevel 直接喂内存。 */
export const noFileStorage = {
  readFile: async () => {
    throw Object.assign(new Error('no file'), { code: 'ENOENT' });
  },
  writeFile: async () => {},
} as unknown as StorageService;
