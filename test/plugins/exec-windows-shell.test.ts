import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import type { SpawnOptions } from '../../packages/api-process/src/index.js';
import type { StorageService } from '../../packages/api-storage/src/index.js';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { LocalProcessService } from '../../packages/plugin-process-local/src/index.js';
import { registerShellTools } from '../../packages/plugin-tool-system/src/tools/shell.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { localDeps, NO_SANDBOX } from '../fixtures/local-deps.js';
import { toolContext } from '../fixtures/tool-call.js';
import { onPlatform } from '../helpers/on-platform.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// Windows 上 exec 把命令原样交给 cmd：命令里的引号、& 与 ! 不经任何一层转义。cmd 的命令行规则在真机上量过，这里只守交出去的样子
// ════════════════════════════════════════════════════════════

/** 起子进程时交给系统的 */
const started = vi.hoisted(() => [] as Array<{ cmd: string; args: string[]; opts: object }>);
vi.mock('node:child_process', async importOriginal => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: (cmd: string, args: string[], opts: object) => {
    started.push({ cmd, args, opts });
    const child = Object.assign(new EventEmitter(), { pid: undefined, stdout: null, stderr: null, stdio: [] });
    setImmediate(() => {
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
    });
    return child;
  },
}));
const proc = new LocalProcessService({} as unknown as StorageService);

it('参数原样接成命令行只在要求时', () => {
  started.length = 0;
  for (const verbatim of [true, undefined]) proc.spawn('zz', ['a "b"'], { verbatim } satisfies SpawnOptions);
  expect(started.map(({ opts }) => opts)).toMatchObject([
    { windowsVerbatimArguments: true },
    { windowsVerbatimArguments: false },
  ]);
});

/** 在 Windows 上调一次 exec，交回它的结果 */
const exec = (command: string, cwd?: string) =>
  onPlatform('win32', async () => {
    started.length = 0;
    const deps = localDeps(process.cwd());
    const forCall: typeof deps.reach.forCall = async call => {
      const credential = await deps.reach.forCall(call);
      return { ...credential, at: input => cwd ?? credential.at(input) };
    };
    const tools: Array<Omit<RegisteredTool, 'pluginName'>> = [];
    registerShellTools(stubBoundTools({ onRegister: tool => tools.push(tool) }), {
      ...deps,
      reach: { ...deps.reach, forCall },
      logger: silentLogger(),
      proc,
      sandbox: NO_SANDBOX,
      maxOutputSize: 65536,
    });
    return JSON.parse(String(await tools[0].handler({ command }, toolContext({ sessionId: 's-win' }))));
  });

it('命令经环境变量原样交给里面一层 cmd，外面一层先把代码页换成 UTF-8：输出里的中文不成乱码', async () => {
  const command = '"C:\\a b\\x.exe" "one & two" !PATH! ^& echo 中文';
  await exec(command);
  expect(started).toMatchObject([
    {
      cmd: 'cmd.exe',
      args: ['/d', '/v:on', '/s', '/c', '"chcp 65001>nul&!EXEC_COMMAND!"'],
      opts: {
        windowsVerbatimArguments: true,
        env: { EXEC_COMMAND: `cmd.exe /d /s /c "${command}"`, PYTHONIOENCODING: 'utf-8' },
      },
    },
  ]);
});

it.each([
  ['几行的（cmd 只跑第一行）', 'echo a\necho b'],
  ['长过 cmd 上限的（cmd 什么都不跑）', 'x'.repeat(8171)],
])('%s不执行，写明怎么办：照交的话退出码还是 0', async (_, command) => {
  expect(await exec(command)).toEqual({ error: expect.stringContaining('写成脚本文件') });
  expect(started).toEqual([]);
});

it('在网络位置里的不执行，写明怎么办：cmd 进不去，会改到系统目录里执行，退出码还是 0', async () => {
  expect(await exec('dir', '\\\\server\\share')).toEqual({ error: expect.stringContaining('网络位置') });
  expect(started).toEqual([]);
});

it('首尾的空行去掉，正好到上限的照执行', async () => {
  const command = 'x'.repeat(8170);
  expect(await exec(`\n${command}\r\n`)).not.toHaveProperty('error');
  expect(started[0].opts).toMatchObject({ env: { EXEC_COMMAND: `cmd.exe /d /s /c "${command}"` } });
});
