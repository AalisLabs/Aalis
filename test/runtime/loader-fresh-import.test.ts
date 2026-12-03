import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// 两个加载器的重新导入：这个包可能在本进程导入过，要的是盘上现在的那一份。看的是 Node 自己的模块缓存，
// 探针（test/fixtures/fresh-import-probe.ts）在真实的进程里跑一遍，这里按它交回的记录断言
describe('重新导入：包目录里的 ES 模块整份换新（真实子进程）', () => {
  const repoRoot = resolve(import.meta.dirname, '..', '..');
  let base: string;
  let observed: Record<string, unknown>;

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'aalis-fresh-'));
    const probe = join(repoRoot, 'test', 'fixtures', 'fresh-import-probe.ts');
    const run = spawnSync(process.execPath, ['--import', 'tsx', probe, base], {
      cwd: repoRoot,
      encoding: 'utf-8',
      timeout: 20_000,
    });
    if (run.status !== 0) throw new Error(`探针没有跑完：${run.stderr}`);
    observed = JSON.parse(run.stdout) as Record<string, unknown>;
  });

  afterAll(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it.each([
    ['按安装集解析的加载器，包在 node_modules 里', 'installed-plain'],
    ['按安装集解析的加载器，包目录是符号链接', 'installed-linked'],
    ['扫目录的加载器，包在目录里', 'scanned-plain'],
    ['扫目录的加载器，包目录是符号链接', 'scanned-linked'],
  ])('%s：包内的文件每次读盘上现在的，包外的依赖始终是同一份，原来那一份不受影响', (_label, name) => {
    // 每组三项：入口引用的包内文件、包目录里嵌着的依赖、调用时才导入的包内文件
    expect(observed[name]).toEqual({
      first: ['v1', 'v1', 'v1'],
      second: ['v2', 'v2', 'v2'],
      third: ['v3', 'v3', 'v3'],
      firstLazyAfterwards: 'v1',
      sharedIsOne: true,
    });
  });
});
