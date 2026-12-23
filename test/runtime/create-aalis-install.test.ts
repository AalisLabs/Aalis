import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { expect, it, onTestFinished, vi } from 'vitest';
import { npmCommand, npmInstall } from '../../packages/create-aalis/src/cli.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

function start() {
  const child = Object.assign(new PassThrough(), { stderr: new PassThrough() });
  vi.mocked(spawn).mockReturnValueOnce(child as never);
  const pending = npmInstall('my-bot');
  return { child, pending };
}

it.each(['ENOENT', 'EACCES'])('npm 无法启动时说明原因 %s 并给出安装重试命令', async code => {
  const { child, pending } = start();
  child.emit('error', new Error(`spawn npm ${code}`));
  child.emit('close', -1);
  const text = toSource((await pending)!);
  expect(text).toContain('npm install 失败');
  expect(text).toContain(`spawn npm ${code}`);
  expect(text).toContain('cd my-bot && npm install');
  expect(text).toContain('安装排障');
});

it('npm 正常退出才算安装成功，非零退出仍有重试指引', async () => {
  const success = start();
  success.child.emit('close', 0);
  await expect(success.pending).resolves.toBeUndefined();
  const failure = start();
  failure.child.emit('close', 1);
  expect(toSource((await failure.pending)!)).toContain('cd my-bot && npm install');
});

it('Windows 上用当前的 Node 跑 npm 的入口脚本，不经 shell：停的就是 npm 自己，参数也没有别人再解释一遍；别的平台直接起 npm', () => {
  const execPath = '/node/node.exe';
  const bundled = '/node/node_modules/npm/bin/npm-cli.js';
  const on = (npmExecPath?: string) => npmCommand({ platform: 'win32', execPath, npmExecPath });
  expect(on('/upgraded/npm/bin/npm-cli.js'), 'npm create 起的：用起它的那份 npm').toEqual([
    execPath,
    ['/upgraded/npm/bin/npm-cli.js'],
  ]);
  expect(on(), '直接用 node 起的：Node 自带的那份').toEqual([execPath, [bundled]]);
  expect(on('/pnpm/bin/pnpm.cjs'), '别的包管理器起的').toEqual([execPath, [bundled]]);
  expect(npmCommand({ platform: 'darwin', execPath, npmExecPath: bundled })).toEqual(['npm', []]);

  const { child } = start();
  child.emit('close', 0);
  expect(vi.mocked(spawn).mock.lastCall?.slice(0, 2)).toEqual(['npm', ['install']]);
  expect(vi.mocked(spawn).mock.lastCall?.[2]).not.toHaveProperty('shell');
  expect(vi.mocked(spawn).mock.lastCall?.[2], '装依赖时与本进程同组，终端的 Ctrl+C 直接到它').toMatchObject({
    detached: false,
  });
});

it('Windows 上下载模板包的 npm 不自成进程组（那样会另开窗口），取消时停的就是它', async () => {
  vi.resetModules();
  vi.doMock('node:process', async original => ({ ...(await original<object>()), platform: 'win32' }));
  onTestFinished(() => {
    vi.doUnmock('node:process');
  });
  const { downloadTemplate } = await import('../../packages/create-aalis/src/cli.js');
  const kill = vi.fn(() => child.emit('close', null));
  const child = Object.assign(new PassThrough(), { stderr: new PassThrough(), pid: 1, kill });
  vi.mocked(spawn).mockReturnValueOnce(child as never);
  const group = vi.spyOn(process, 'kill').mockReturnValue(true);
  onTestFinished(() => group.mockRestore());
  const controller = new AbortController();
  const pending = downloadTemplate({}, () => {}, controller.signal);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(vi.mocked(spawn).mock.lastCall?.[2]).toMatchObject({ detached: false });
  expect(kill.mock.calls).toEqual([['SIGKILL']]);
  expect(group).not.toHaveBeenCalled();
});
