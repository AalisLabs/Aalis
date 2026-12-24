import { renameSync, writeFileSync } from 'node:fs';

// FsYamlConfigProvider 监听测试的计时与写盘辅助。隔多久看一次写死在 yaml-file.ts 里、没有导出，这里对齐同一个值；连着两次看到的一样才读。
const POLL_MS = 300;

export const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** 轮询等待条件成立；成立即返回，超时返回最后一次判定。 */
export async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await sleep(25);
  }
  return cond();
}

/** 静默期：等足看两次加余量，用于断言「不该触发」。 */
export const quiet = (): Promise<void> => sleep(2 * POLL_MS + 200);

/** 等「开始监听即核对」的那一次做完：之后的写入只能由监听发现 */
export const settle = (): Promise<void> => sleep(POLL_MS + 150);

/** 原子替换——编辑器/`sed -i`/`vim` 默认保存的做法，会换掉 inode。 */
export function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content, 'utf-8');
  renameSync(tmp, path);
}
