// 内核契约的每一条都有用例守：docs/design/kernel-contract.md 第一节的每条规则、第二节的每项接口约定，都至少在 test/kernel 的
// 一个 describe 或 it 标题里写着（「规则 N」，几条连写成「规则 8、11」；「接口约定「<第二节的粗体名>」」，名字去掉反引号）。
// 标题里写了文档里没有的规则号或约定名也算错：规则改了号、约定改了名时，标签跟着改。
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const contract = readFileSync(join(here, '../../docs/design/kernel-contract.md'), 'utf-8');

/** 两个二级标题之间的正文 */
function section(heading: string): string {
  const start = contract.indexOf(`\n## ${heading}`);
  if (start < 0) throw new Error(`契约里没有「${heading}」一节`);
  const end = contract.indexOf('\n## ', start + 1);
  return contract.slice(start, end < 0 ? undefined : end);
}

const rules = [...section('一、').matchAll(/^(\d+)\. \*\*/gm)].map(match => Number(match[1]));
const conventions = [...section('二、').matchAll(/^- \*\*(.+?)\*\*/gm)].map(match => match[1].replaceAll('`', ''));

/** 调用的最左边那个名字：`it.each(cases)(…)` 是 it */
function callee(expression: ts.Expression): string | undefined {
  while (ts.isPropertyAccessExpression(expression) || ts.isCallExpression(expression))
    expression = expression.expression;
  return ts.isIdentifier(expression) ? expression.text : undefined;
}

/** test/kernel 各文件里 describe / it 调用的标题：第一个参数是字符串或模板字面量的 */
const titles = readdirSync(here)
  .filter(file => file.endsWith('.test.ts'))
  .flatMap(file => {
    const source = ts.createSourceFile(file, readFileSync(join(here, file), 'utf-8'), ts.ScriptTarget.Latest);
    const found: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && /^(?:describe|it)$/.test(callee(node.expression) ?? '')) {
        const [first] = node.arguments;
        if (first && (ts.isStringLiteral(first) || ts.isTemplateLiteral(first))) found.push(first.getText(source));
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
  });

const taggedRules = new Set(
  titles.flatMap(title =>
    [...title.matchAll(/规则 (\d+(?:、\d+)*)/g)].flatMap(match => match[1].split('、').map(Number)),
  ),
);
const taggedConventions = new Set(
  titles.flatMap(title => [...title.matchAll(/接口约定「(.+?)」/g)].map(match => match[1])),
);

describe('内核契约逐条有用例守', () => {
  it('读得出契约的规则与接口约定：规则从 1 起连续编号，约定名不重复', () => {
    expect(rules.length).toBeGreaterThan(0);
    expect(rules).toEqual(rules.map((_, i) => i + 1));
    expect(conventions.length).toBeGreaterThan(0);
    expect(new Set(conventions).size).toBe(conventions.length);
  });

  it('每条规则、每项接口约定都至少有一个用例标题标着它', () => {
    expect(rules.filter(n => !taggedRules.has(n))).toEqual([]);
    expect(conventions.filter(name => !taggedConventions.has(name))).toEqual([]);
  });

  it('用例标题里标的规则号与约定名都在契约里', () => {
    expect([...taggedRules.keys()].filter(n => !rules.includes(n))).toEqual([]);
    expect([...taggedConventions.keys()].filter(name => !conventions.includes(name))).toEqual([]);
  });
});
