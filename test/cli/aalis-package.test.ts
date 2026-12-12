import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// 不带前缀的 aalis 包：装上就有 aalis 命令，就是 @aalis/cli 带的那一个，包里不另写逻辑

const PACKAGES = join(dirname(fileURLToPath(import.meta.url)), '../../packages');
const manifest = (dir: string) => JSON.parse(readFileSync(join(PACKAGES, dir, 'package.json'), 'utf-8'));

describe('aalis 包', () => {
  it('命令与 @aalis/cli 的同名，入口只引 @aalis/cli 的命令入口，依赖只有 @aalis/cli', () => {
    const shell = manifest('aalis');
    const cli = manifest('cli');
    expect(shell.name).toBe('aalis');
    expect(Object.keys(shell.bin)).toEqual(Object.keys(cli.bin));
    expect(Object.keys(shell.dependencies)).toEqual(['@aalis/cli']);
    const entry = readFileSync(
      join(PACKAGES, 'aalis/src', shell.bin.aalis.replace(/^dist\/(.*)\.js$/, '$1.ts')),
      'utf-8',
    );
    const imports = [...entry.matchAll(/^import\s+(?:[^'"]+\s+from\s+)?['"]([^'"]+)['"]/gm)].map(m => m[1]);
    expect(imports).toEqual([`@aalis/cli/${cli.bin.aalis}`]);
  });
});
