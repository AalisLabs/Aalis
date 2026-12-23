import { copyFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shellCommand } from '../../packages/api-sandbox/src/index.js';
import type { StorageService } from '../../packages/api-storage/src/index.js';
import { onPlatform } from '../helpers/on-platform.js';

// Windows 上找不带目录的程序名，缺省先找当前目录：Node 起进程时看的是宿主自己的环境，cmd 看的是它的。沙箱里的命令写得进工作目录，在那里
// 放一个 git.bat，之后批准在本机执行的 git 就是它。环境里有 NoDefaultCurrentDirectoryInExePath（不看值）时两处都不先找
const SWITCH = 'NoDefaultCurrentDirectoryInExePath';

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv(SWITCH, undefined);
});
afterEach(() => vi.unstubAllEnvs());
const load = () => import('../../packages/plugin-process-local/src/index.js');

it('载入进程服务：Windows 上宿主自己的环境里设上，别的系统上不设', async () => {
  await onPlatform('linux', load);
  expect(process.env[SWITCH]).toBeUndefined();
  vi.resetModules();
  await onPlatform('win32', load);
  expect(process.env[SWITCH]).toBe('1');
});

it('一行命令交给 cmd 时：它自己的环境里也设上（环境可以来自终端，里面没有）', async () => {
  const { env } = await onPlatform('win32', () => shellCommand('git status', 'D:\\proj'));
  expect(env).toMatchObject({ [SWITCH]: '1' });
});

describe.runIf(process.platform === 'win32')('工作目录里放着同名的程序', () => {
  let W = '';
  beforeEach(() => {
    W = realpathSync.native(mkdtempSync(join(tmpdir(), 'zz-lookup-')));
  });
  afterEach(() => rmSync(W, { recursive: true, force: true, maxRetries: 5 }));
  const plant = (name: string) => copyFileSync(`${process.env.SystemRoot}\\System32\\whoami.exe`, join(W, name));
  const run = async (line: string) => {
    const { LocalProcessService } = await load();
    const { cmd, args, env, ...rest } = shellCommand(line, W);
    const { [SWITCH]: _, ...own } = process.env;
    return (
      await new LocalProcessService({} as StorageService).spawn(cmd, args, { ...rest, env: { ...own, ...env } }).wait()
    ).stdout;
  };

  it('cmd.exe：执行的是系统的', async () => {
    plant('cmd.exe');
    expect(await run('echo ran')).toBe('ran\r\n');
  });

  it('git.bat：命令写 git 时执行的是 PATH 上的；写 .\\ 的照样执行当前目录里的', async () => {
    writeFileSync(join(W, 'git.bat'), '@echo planted\r\n');
    expect(await run('git --version')).toMatch(/^git version/);
    expect(await run('.\\git.bat')).toBe('planted\r\n');
  });

  it('git.exe：不经 cmd 直接起的（/diff 的 git）同样', async () => {
    plant('git.exe');
    const { LocalProcessService } = await load();
    const { stdout } = await new LocalProcessService({} as StorageService)
      .spawn('git', ['--version'], { cwd: W })
      .wait();
    expect(stdout).toMatch(/^git version/);
  });
});
