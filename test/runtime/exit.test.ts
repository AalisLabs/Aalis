import { lookup } from 'node:dns';
import { stat } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exitProcess } from '../../packages/runtime/src/exit.js';

// 真的退出由 test/integration/start-aalis-process.test.ts 起子进程守；这里只看什么时候要在退出钩子里多等

const before = process.listeners('exit');

/** 调一次 exitProcess，交回它登记的退出钩子数；真的 process.exit 不执行 */
function hooksAdded(code: number): number {
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  exitProcess(code);
  expect(exit.mock.calls).toEqual([[code]]);
  return process.listeners('exit').length - before.length;
}

// 每条只看它自己起的那一个：先等前面的（测试框架自己的也在内）都返回
beforeEach(() =>
  vi.waitFor(() => expect(process.getActiveResourcesInfo().filter(name => name.includes('Req'))).toEqual([])),
);

afterEach(() => {
  vi.restoreAllMocks();
  for (const listener of process.listeners('exit')) if (!before.includes(listener)) process.off('exit', listener);
});

describe('exitProcess', () => {
  it('没有还没返回的：当场退出，不登记钩子', () => {
    expect(hooksAdded(7)).toBe(0);
  });

  it('刚关完一个文件（日志文件写完就关，平常每次退出都是这样）：不当成还没返回，不多等', async () => {
    const file = await open(import.meta.filename);
    await file.close();
    expect(process.getActiveResourcesInfo()).toContain('CloseReq');
    expect(hooksAdded(7)).toBe(0);
  });

  it.skipIf(process.platform === 'win32').each([
    ['读文件', () => readFile(import.meta.filename)],
    ['回调形式的文件操作', () => new Promise(done => stat(import.meta.filename, done))],
    ['域名解析', () => new Promise(done => lookup('localhost', done))],
  ])('%s还没返回：登记一个钩子', async (_name, start) => {
    const pending = start();
    expect(hooksAdded(7)).toBe(1);
    await pending;
  });

  it('Windows 上照旧直接退出：process.execve 在那里也有，一调就抛错', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
    const pending = readFile(import.meta.filename);
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      expect(hooksAdded(7)).toBe(0);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
    await pending;
  });
});
