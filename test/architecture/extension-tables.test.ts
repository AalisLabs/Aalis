import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const PACKAGES = join(import.meta.dirname, '../../packages');

// 事件、钩子与贡献点的「名字 → 类型」扩展表各在自己的契约包里声明，条目由领域契约包与插件经类型增补注入。
// 契约包自己只声明空接口：写了条目或继承了别的接口，就是契约包替某个领域定了类型。
describe('扩展表在契约包里保持为空', () => {
  it.each([
    ['api-events', 'AalisEvents'],
    ['api-hooks', 'HookContextMap'],
    ['api-contributions', 'ContributionPointMap'],
  ])('%s 的 %s', (pkg, name) => {
    const file = join(PACKAGES, pkg, 'src/index.ts');
    const text = readFileSync(file, 'utf-8');
    expect(text).toContain(`export interface ${name} {}`);
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const nonEmpty: string[] = [];
    const visit = (node: ts.Node): void => {
      if (
        ts.isInterfaceDeclaration(node) &&
        node.name.text === name &&
        (node.members.length > 0 || node.heritageClauses?.length)
      ) {
        nonEmpty.push(node.getText(source).split('\n')[0]);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(nonEmpty).toEqual([]);
  });
});
