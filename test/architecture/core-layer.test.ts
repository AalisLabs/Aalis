import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// @aalis/core 是通用运行层：不依赖平台，也不带第三方依赖。它能引的只有内核与仓内别的包；
// Node 专有的东西在 @aalis/runtime。
const PKG = join(dirname(fileURLToPath(import.meta.url)), '../../packages/core');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = join(dir, entry.name);
    return entry.isDirectory() ? sources(full) : entry.name.endsWith('.ts') ? [full] : [];
  });
}

/** 源码里字面量的模块说明符：import、export-from、动态 import 与 import 类型 */
function specifiers(source: string): string[] {
  return ts.preProcessFile(source, true, true).importedFiles.map(file => file.fileName);
}

describe('@aalis/core 不依赖平台、不带第三方依赖', () => {
  it('探针认得出各种引入写法', () => {
    expect(
      specifiers(
        "import a from 'node:fs'; export * from 'yaml'; void import('chalk'); type T = import('@aalis/kernel').Logger;",
      ),
    ).toEqual(['node:fs', 'yaml', 'chalk', '@aalis/kernel']);
  });

  it('运行时依赖都是仓内的包', () => {
    const pkg = JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf-8')) as {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    const names = [pkg.dependencies, pkg.optionalDependencies, pkg.peerDependencies].flatMap(deps =>
      Object.keys(deps ?? {}),
    );
    expect(names).toContain('@aalis/kernel');
    expect(names.filter(name => !name.startsWith('@aalis/'))).toEqual([]);
  });

  it('源码只引相对路径与仓内的包', () => {
    const files = sources(join(PKG, 'src'));
    expect(files.length).toBeGreaterThan(0);
    const offenders = files.flatMap(file =>
      specifiers(readFileSync(file, 'utf-8'))
        .filter(spec => !spec.startsWith('.') && !spec.startsWith('@aalis/'))
        .map(spec => `${relative(PKG, file)} → ${spec}`),
    );
    expect(offenders).toEqual([]);
  });
});
