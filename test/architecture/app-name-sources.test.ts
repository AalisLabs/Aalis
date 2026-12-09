import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// ════════════════════════════════════════════════════════════
// 应用的名字只有宿主知道
//
// 以 runtime 为底座的应用可以不叫 aalis（start 的 name）：日志的根 scope、终端提示的前缀与环境变量名的前缀都由宿主
// 按应用名派生。插件用 core 发的 logger 写日志，要名字就经 host-paths 取（name、displayName 与 envPrefix）。
// 所以 schema-log（定义日志器）与 runtime（宿主）之外，packages 下的源码不自建日志器（不引用 DefaultLogger），不写以
// `[aalis]` 打头的文字，也不出现 `AALIS_` 打头的环境变量名（属性名、方括号里的键、整串就是它的字符串）。
//
// 扫描面是 packages/*/src，测试不在其列。
// ════════════════════════════════════════════════════════════

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const EXEMPT = new Set(['schema-log', 'runtime']);
const ENV_NAME = /^AALIS_[A-Z0-9_]+$/;

/** 一个源文件里把应用名写死的位置（`行:列`） */
function findHardcodedName(fileName: string, text: string): string[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const hits: string[] = [];
  const visit = (node: ts.Node) => {
    const literal = ts.isStringLiteralLike(node) || ts.isTemplateHead(node) ? node.text : undefined;
    const propertyName =
      ts.isIdentifier(node) &&
      (ts.isPropertyAccessExpression(node.parent) || ts.isPropertyAssignment(node.parent)) &&
      node.parent.name === node;
    if (
      (ts.isIdentifier(node) && node.text === 'DefaultLogger') ||
      literal?.startsWith('[aalis]') ||
      (literal !== undefined && ENV_NAME.test(literal)) ||
      (propertyName && ENV_NAME.test(node.text))
    ) {
      const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      hits.push(`${line + 1}:${character + 1}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return (readdirSync(dir, { recursive: true }) as string[])
    .filter(file => /\.(ts|tsx|mts)$/.test(file) && !file.endsWith('.d.ts') && !/\.test\.tsx?$/.test(file))
    .map(file => join(dir, file));
}

describe('应用名守卫', () => {
  it.each([
    [
      '自建日志器',
      "import { DefaultLogger, LogHub } from '@aalis/schema-log';\nconst log = new DefaultLogger('aalis:mine', 'info', new LogHub());",
    ],
    ['写死的终端前缀', "console.error('[aalis] 出错了');"],
    ['模板串里写死的终端前缀', `console.error(\`[aalis] \${reason}\`);`],
    ['读环境变量', 'const dir = process.env.AALIS_DATA;'],
    ['方括号读环境变量', "const profile = env['AALIS_PROFILE'];"],
    ['给子进程设环境变量', 'spawn(cmd, { env: { AALIS_DATA: dir } });'],
  ])('认出%s', (_label, code) => {
    expect(findHardcodedName('fixture.ts', code).length).toBeGreaterThan(0);
  });

  it('注释、句子里提到的变量名与别的常量名不算', () => {
    const code = "// new DefaultLogger('[aalis]')、AALIS_DATA\nconst AALIS_KEYWORD = '设 AALIS_DATA 可换到别处';";
    expect(findHardcodedName('fixture.ts', code)).toEqual([]);
  });

  it('schema-log 与 runtime 之外的包不把应用名写死', () => {
    const packages = join(ROOT, 'packages');
    const files = readdirSync(packages, { withFileTypes: true })
      .filter(d => d.isDirectory() && !EXEMPT.has(d.name))
      .flatMap(d => sourceFiles(join(packages, d.name, 'src')));
    const offenders = files.flatMap(file =>
      findHardcodedName(file, readFileSync(file, 'utf-8')).map(hit => `${relative(ROOT, file)}:${hit}`),
    );
    expect(files.length).toBeGreaterThan(300);
    expect(offenders).toEqual([]);
  });
});
