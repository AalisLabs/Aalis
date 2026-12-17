import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// ════════════════════════════════════════════════════════════
// 日志中枢只给宿主
//
// 写日志是 core 发给每个插件的 logger；读整个日志流是宿主的管理能力，插件在 uses 里声明 host-logs
// （@aalis/core 的 hostLogs）才拿得到，订阅归本次激活。除了 schema-log（定义它）与 runtime（宿主：控制台、文件日志与
// host-logs 的提供都接在中枢上），packages 下的源码不引用中枢的类 LogHub 与 runtime 导出的那一个 logHub：导入、命名空间访问
// 与方括号都算。
//
// 扫描面是 packages/*/src，测试不在其列。
// ════════════════════════════════════════════════════════════

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const EXEMPT = new Set(['schema-log', 'runtime']);
/** 中枢的类，与 runtime 导出的宿主中枢 */
const NAMES = new Set(['LogHub', 'logHub']);

/** 一个源文件里引用日志中枢的位置（`行:列`） */
function findLogHub(fileName: string, text: string): string[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const hits: string[] = [];
  const visit = (node: ts.Node) => {
    const named = ts.isIdentifier(node) && NAMES.has(node.text);
    const indexed =
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      NAMES.has(node.argumentExpression.text);
    if (named || indexed) {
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

describe('日志中枢守卫', () => {
  it.each([
    ['具名导入', "import { LogHub } from '@aalis/schema-log';"],
    ['改名导入', "import { LogHub as Hub } from '@aalis/schema-log';"],
    ['命名空间访问', "import * as log from '@aalis/schema-log';\nnew log.LogHub().onEntry(() => {});"],
    ['方括号', "import * as log from '@aalis/schema-log';\nnew log['LogHub']();"],
    ['宿主中枢的具名导入', "import { logHub } from '@aalis/runtime';\nlogHub.onEntry(() => {});"],
    ['宿主中枢的改名导入', "import { logHub as hub } from '@aalis/runtime';"],
    ['宿主中枢的命名空间访问', "import * as host from '@aalis/runtime';\nhost.logHub.onEntry(() => {});"],
    ['宿主中枢的方括号', "import * as host from '@aalis/runtime';\nhost['logHub'];"],
  ])('认出%s', (_label, code) => {
    expect(findLogHub('fixture.ts', code).length).toBeGreaterThan(0);
  });

  it('注释与普通字符串不算', () => {
    expect(findLogHub('fixture.ts', "// LogHub logHub\nconst s = 'LogHub';\nconst t = 'logHub';")).toEqual([]);
  });

  it('schema-log 与 runtime 之外的包不引用日志中枢', () => {
    const packages = join(ROOT, 'packages');
    const files = readdirSync(packages, { withFileTypes: true })
      .filter(d => d.isDirectory() && !EXEMPT.has(d.name))
      .flatMap(d => sourceFiles(join(packages, d.name, 'src')));
    const offenders = files.flatMap(file =>
      findLogHub(file, readFileSync(file, 'utf-8')).map(hit => `${relative(ROOT, file)}:${hit}`),
    );
    expect(files.length).toBeGreaterThan(300);
    expect(offenders).toEqual([]);
  });
});
