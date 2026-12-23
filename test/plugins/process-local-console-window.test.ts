import { expect, it, vi } from 'vitest';
import type { StorageService } from '../../packages/api-storage/src/index.js';
import { LocalProcessService } from '../../packages/plugin-process-local/src/index.js';

/** 起子进程时交给系统的选项 */
const started = vi.hoisted(() => [] as import('node:child_process').SpawnOptions[]);
vi.mock('node:child_process', async importOriginal => {
  const cp = await importOriginal<typeof import('node:child_process')>();
  return {
    ...cp,
    spawn: (cmd: string, args: string[], opts: import('node:child_process').SpawnOptions) => {
      started.push(opts);
      return cp.spawn(cmd, args, opts);
    },
  };
});

it.each([
  ['一条命令：不开控制台窗口（Windows 上宿主没有控制台时，系统缺省给每条命令弹一个）', {}, true],
  ['显式 detached 的：不要求藏起窗口，它可能是给人看的（浏览器）', { detached: true }, false],
])('起%s', async (_what, opts, hidden) => {
  started.length = 0;
  await new LocalProcessService({} as unknown as StorageService)
    .spawn(process.execPath, ['-e', ''], { ...opts, stdio: 'ignore' })
    .wait();
  expect(started[0].windowsHide).toBe(hidden);
});
