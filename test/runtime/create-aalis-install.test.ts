import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { npmInstall } from '../../packages/create-aalis/src/cli.js';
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
