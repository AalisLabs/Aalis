import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * `aalis` 命令的部署目录：从 start 往上找第一个在 dependencies 里依赖了 @aalis/runtime 的 package.json，交回它所在的目录；别的
 * package.json（没依赖它的、读不出的）跳过，到根也没有时交回 start
 */
export function findAppDir(start: string): string {
  let dir = start;
  for (;;) {
    if (dependsOnRuntime(join(dir, 'package.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

function dependsOnRuntime(file: string): boolean {
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(file, 'utf-8'));
  } catch {
    return false;
  }
  const deps = (manifest as { dependencies?: unknown } | null)?.dependencies;
  return typeof deps === 'object' && deps !== null && '@aalis/runtime' in deps;
}
