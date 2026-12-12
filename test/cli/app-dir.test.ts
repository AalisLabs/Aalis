import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findAppDir } from '../../packages/cli/src/app-dir.js';

// ════════════════════════════════════════════════════════════
// `aalis` 命令定部署目录：从当前目录往上找第一个在 dependencies 里依赖了 @aalis/runtime 的 package.json，它所在的目录就是
// 部署目录；别的 package.json（没依赖它的、只在 devDependencies 里的、读不出的）跳过、接着往上；到根也没有时用当前目录
// ════════════════════════════════════════════════════════════

const run = promisify(execFile);
const BIN = fileURLToPath(new URL('../../packages/cli/src/bin.ts', import.meta.url));
const tsx = createRequire(import.meta.url).resolve('tsx');

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'aalis-app-dir-')));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** 在 dir 下写 package.json（text 原样写），交回 dir */
async function pkg(dir: string, text: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'package.json'), text);
  return dir;
}
const json = (value: unknown) => JSON.stringify(value);

describe('findAppDir', () => {
  it('当前目录就是项目：取它', async () => {
    const project = await pkg(join(root, 'bot'), json({ dependencies: { '@aalis/runtime': '^0.23.0' } }));
    expect(findAppDir(project)).toBe(project);
  });

  it('在项目的子目录里，中间隔着没依赖它的、只在 devDependencies 里的与读不出的 package.json：都跳过，取项目目录', async () => {
    const project = await pkg(join(root, 'bot'), json({ dependencies: { '@aalis/runtime': '^0.23.0' } }));
    await pkg(join(project, 'a'), json({ dependencies: { other: '1.0.0' } }));
    await pkg(join(project, 'a', 'b'), json({ devDependencies: { '@aalis/runtime': '^0.23.0' } }));
    const start = await pkg(join(project, 'a', 'b', 'c'), '{ 不是 JSON');
    expect(findAppDir(start)).toBe(project);
  });

  it('往上都没有：用起点目录', async () => {
    const start = join(root, 'x', 'y');
    await mkdir(start, { recursive: true });
    expect(findAppDir(start)).toBe(start);
  });
});

it('aalis 命令：--help 写出用法，退出码 0', async () => {
  const project = await pkg(join(root, 'bot'), json({ dependencies: { '@aalis/runtime': '^0.23.0' } }));
  const { stdout } = await run(process.execPath, ['--import', tsx, BIN, '--help'], { cwd: project, timeout: 10_000 });
  expect(stdout).toContain('Usage: aalis [--data <dir> | --profile <name>]');
});
