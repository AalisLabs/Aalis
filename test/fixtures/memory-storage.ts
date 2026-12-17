import { memoryStorage as memoryFiles } from './memory-files.js';

/**
 * 定时任务读写 data 根下的持久化文件。会话管理清理附件时，也从同一张文件表列目录。
 * `seed` 预置文件内容；`files` 供测试读写盘结果，`service` 交给 provide。读写时根名不认识与 storage-local 一样报「未知存储根」
 */
export function memoryStorage(seed: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(seed));
  const knownRoot = (uri: string) => {
    const root = uri.slice(0, uri.indexOf(':/'));
    if (root !== 'data') throw new Error(`未知存储根: ${root}（已注册根: data）`);
  };
  return {
    files,
    service: {
      list: memoryFiles(files).list,
      async readFile(uri: string) {
        knownRoot(uri);
        const v = files.get(uri);
        if (v === undefined) throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
        return v;
      },
      async writeFile(uri: string, data: string | Buffer) {
        knownRoot(uri);
        files.set(uri, typeof data === 'string' ? data : data.toString('utf-8'));
      },
    },
  };
}
