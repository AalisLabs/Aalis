import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StorageService } from '../../packages/api-storage/src/index.js';
import { LocalProcessService } from '../../packages/plugin-process-local/src/index.js';
import { within } from '../helpers/settling.js';

// 起了子进程之后隔一阵才等它，或从不等它。起真的进程

// spawn 与 wait 不用 storage
const proc = new LocalProcessService({} as unknown as StorageService);
const later = () => new Promise(resolve => setTimeout(resolve, 200));

afterEach(() => vi.restoreAllMocks());

it.skipIf(process.platform === 'win32')('从不 wait() 的带时限，到点之前自己退了：到点不再对那一组发信号', async () => {
  const kill = vi.spyOn(process, 'kill');
  const handle = proc.spawn(process.execPath, ['-e', ''], { timeout: 1500 });
  handle.stdout?.resume();
  await within(new Promise(resolve => handle.stdout?.on('close', resolve)), 1400);
  await new Promise(resolve => setTimeout(resolve, 1700));
  // 信号 0 是探那一组还在不在
  expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
});

describe('起了之后隔一阵才 wait()', () => {
  it('这时已经退出了的：交回退出码', async () => {
    const handle = proc.spawn(process.execPath, ['-e', 'process.exitCode = 7']);
    await later();
    expect(await within(handle.wait(), 5000)).toMatchObject({ code: 7, signal: null });
  });

  it('输出不收的、已经被信号结束了的', async () => {
    const handle = proc.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    await later();
    handle.kill('SIGKILL');
    await later();
    expect(await within(handle.wait(), 5000)).toMatchObject({ code: null, signal: 'SIGKILL' });
  });

  it('没起起来的：照样报为什么', async () => {
    const handle = proc.spawn('没有这个命令', []);
    await later();
    await expect(within(handle.wait(), 5000)).rejects.toThrow('ENOENT');
  });
});

describe('没起起来的：以原因拒绝，不当成跑完', () => {
  // 不收输出的没有管道，Node 报错之后随即报关闭
  it.each(['pipe', 'ignore', 'inherit'] as const)('起了马上等（%s）', async stdio => {
    await expect(within(proc.spawn('没有这个命令', [], { stdio }).wait(), 5000)).rejects.toThrow('ENOENT');
  });
});
