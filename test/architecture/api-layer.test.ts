import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { compilerOptions, memoryProgram, ROOT, sourceFiles } from '../helpers/package-program.js';

// ════════════════════════════════════════════════════════════
// 契约包（api-*）、schema-* 与名字不带 node 的 util-* 只用标准 JS：ES 标准库，加登记过的 Web 标准全局。Node 专有的一样不用，只写在
// 类型里也不行：契约是各方都绕不开的约定，网页界面在浏览器里引它，提供者也可以由别的语言实现，约定里带着 Node 的东西，它们就得
// 仿一份。要用 Node 的工具包叫 util-node-*，上面几类包不依赖它。
//
// 逐个名字查它声明在哪：浏览器的声明一同加载，那里有的是 Web 标准，只有 @types/node 有的是 Node 专有。不靠「去掉 Node 的类型看
// 编译报什么」：前一处报错会盖住后一处。源码查过，编译器写出的声明文件再查一遍：导出的类型由编译器推断时（交回 setTimeout 的结果），
// Node 的名字只出现在声明文件里。
// ════════════════════════════════════════════════════════════

const PURE = /^(api|schema)-|^util-(?!node-)/;

/** 用着 Node、名字还不是 util-node-* 的工具包，只减不增 */
const MISNAMED = ['util-chromium', 'util-content-dirs', 'util-net-address'];

/** 还没去掉的 Node 用法：包 → 名字 → 处数，只减不增。只出现在声明文件里的，名字前面写声明文件名 */
const DEBTS: Record<string, Record<string, number>> = {
  'api-checkpoint': { Buffer: 1 },
  'api-llm': { 'Buffer.toString': 1, 'NodeJS.Timeout.unref': 3 },
  'api-network': {
    '"http".Agent': 2,
    '"http".IncomingMessage': 3,
    '"http".Server': 2,
    '"http".ServerResponse': 2,
    '"node:buffer"': 1,
    '"node:http"': 1,
    '"node:stream"': 1,
    Buffer: 5,
    'BufferConstructor.alloc': 1,
    'BufferConstructor.concat': 1,
    'Stream.Duplex': 2,
  },
  'api-process': { '"node:stream"': 1, NodeJS: 2, 'NodeJS.Signals': 2, 'Stream.Readable': 3 },
  'api-reach': { NodeJS: 9, 'NodeJS.Platform': 9 },
  'api-sandbox': {
    'NodeJS.Process.platform': 2,
    'Stream.Readable.on': 1,
    process: 2,
  },
  'api-storage': {
    '"node:stream"': 1,
    Buffer: 11,
    'BufferConstructor.concat': 1,
    BufferEncoding: 2,
    'Stream.Readable': 3,
  },
};

/** 用到的 Web 标准全局。加一个之前，确认浏览器、Node、Deno、Bun 与 Workers 都提供 */
const WEB_GLOBALS = [
  'AbortController',
  'AbortSignal',
  'DOMException',
  'ReadableStream',
  'RequestInit',
  'Response',
  'TextDecoder',
  'URL',
  'clearTimeout',
  'crypto',
  'performance',
  'setTimeout',
  'structuredClone',
];

/** 内核、core 与同样只用标准 JS 的包之外的依赖。仓外的加一个之前，确认它自己也不用 Node；仓内的是欠账，只减不增 */
const OTHER_DEPENDENCIES: Record<string, string[]> = {
  'api-session-protocol': ['zod'],
  'api-skills': ['@aalis/util-content-dirs'],
};

const OPTIONS = { ...compilerOptions(), noEmit: false, emitDeclarationOnly: true, declarationMap: false };

const PACKAGES = join(ROOT, 'packages');
const packageOf = (file: string) => relative(PACKAGES, file).split(/[\\/]/)[0];

function originOf(declaration: ts.Declaration): 'es' | 'web' | 'node' | 'other' {
  const file = declaration.getSourceFile().fileName;
  if (/\/typescript\/lib\/lib\.dom\./.test(file)) return 'web';
  if (/\/typescript\/lib\/lib\./.test(file)) return 'es';
  return /\/node_modules\/(@types\/node|undici-types)\//.test(file) ? 'node' : 'other';
}

/** 一份文件里用到的 Node 专有的名字与 Web 标准全局，一处一个 */
function namesIn(program: ts.Program, file: string): { node: string[]; web: string[] } {
  const checker = program.getTypeChecker();
  const names = { node: [] as string[], web: [] as string[] };
  const visit = (node: ts.Node): void => {
    // 字符串：模块名，与按名字取成员的（process['env']）
    if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) {
      let symbol = ts.isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : checker.getSymbolAtLocation(node);
      if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
      const origins = new Set(symbol?.declarations?.map(originOf));
      if (symbol && origins.size > 0 && !origins.has('es') && !origins.has('other')) {
        const name = checker.getFullyQualifiedName(symbol).replace(/^global\./, '');
        if (!origins.has('web')) names.node.push(name);
        // 带点的是全局对象上的成员，跟着那个全局算
        else if (!name.includes('.')) names.web.push(name);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(program.getSourceFile(file)!);
  return names;
}

/**
 * 这些源文件用到的：Node 专有的按包、名字数处数，Web 标准全局只列名字。声明文件照各包平常构建的来，不带浏览器的声明：没标返回类型的
 * `new URL()`，那时写出来的是 Node 的类型
 */
function scan(create: (options: ts.CompilerOptions) => ts.Program, files: readonly string[]) {
  const program = create(OPTIONS);
  const built = create({ ...OPTIONS, lib: ['lib.es2023.d.ts'] });
  const node: Record<string, Record<string, number>> = {};
  const web = new Set<string>();
  const count = (pkg: string, name: string) => {
    node[pkg] ??= {};
    node[pkg][name] = (node[pkg][name] ?? 0) + 1;
  };
  const declarations = new Map<string, string>();
  for (const file of files) {
    const names = namesIn(program, file);
    for (const name of names.node) count(packageOf(file), name);
    for (const name of names.web) web.add(name);
    const source = program.getSourceFile(file)!;
    // Node 在标准对象上另加的成员（performance.eventLoopUtilization）：浏览器的声明里没有，编译报在这个名字上。2688 是三斜线引用的
    // 包还没构建，不算
    for (const { code, start, length } of program.getSemanticDiagnostics(source)) {
      if (code !== 2688) count(packageOf(file), source.text.substr(start!, length));
    }
    const { emitSkipped } = built.emit(built.getSourceFile(file), (_, text) =>
      declarations.set(source.fileName.replace(/\.ts$/, '.d.ts'), text),
    );
    if (emitSkipped) throw new Error(`${file} 写不出声明文件`);
  }
  const written = Object.fromEntries(Object.entries(node).map(([pkg, names]) => [pkg, new Set(Object.keys(names))]));
  const declared = memoryProgram(declarations, compilerOptions());
  for (const file of declarations.keys()) {
    const pkg = packageOf(file);
    for (const name of namesIn(declared, file).node) {
      if (!written[pkg]?.has(name)) count(pkg, `${basename(file)} ${name}`);
    }
  }
  return { node, web: [...web].sort() };
}

const FIXTURE = join(PACKAGES, 'api-llm/src/zz-fixture.ts').replaceAll('\\', '/');

const SOURCE = `import type { Server } from 'node:http';
import * as fs from 'node:fs';
import 'node:path';
export const os = (): unknown => import('node:os');
export let server: Server | undefined;
export const read = (): unknown => fs.statSync('');
export const bytes = (): Uint8Array => Buffer.from('');
export const env = (): unknown => process['env'];
export const bag = (): unknown => ({ setImmediate });
export type Platform = NodeJS.Platform;
export const here: string = import.meta.dirname;
export const spent = (): unknown => performance.eventLoopUtilization();
export const dispatched = (): unknown => fetch('x:', { dispatcher: undefined });
export const later = () => setTimeout(() => {}, 1);
export const parsed = () => new URL('x:');
export const standard = async (res: Response, url = new URL('x:')): Promise<unknown> => [
  performance.now(),
  AbortSignal.any([]).aborted,
  res.body?.getReader(),
  import.meta.url,
  url.href,
  new Map([[Symbol.iterator, Uint8Array.of(1).at(0)]]),
  document.title,
];
`;

describe('契约包、schema 包与名字不带 node 的工具包只用标准 JS', () => {
  const packages = readdirSync(PACKAGES).filter(name => existsSync(join(PACKAGES, name, 'package.json')));
  const pure = packages.filter(name => PURE.test(name) && !MISNAMED.includes(name));

  it('认得出 Node 专有的各种写法与只在声明文件里的，标准的不算', () => {
    expect(scan(options => memoryProgram(new Map([[FIXTURE, SOURCE]]), options), [FIXTURE])).toEqual({
      node: {
        'api-llm': {
          '"node:http"': 1,
          '"http".Server': 2,
          '"node:fs"': 3,
          '"fs".statSync': 1,
          '"node:path"': 1,
          '"node:os"': 1,
          Buffer: 1,
          'BufferConstructor.from': 1,
          process: 1,
          'NodeJS.Process.env': 1,
          setImmediate: 1,
          NodeJS: 1,
          'NodeJS.Platform': 1,
          'ImportMeta.dirname': 1,
          eventLoopUtilization: 1,
          dispatcher: 1,
          'zz-fixture.d.ts NodeJS.Timeout': 1,
          'zz-fixture.d.ts "url"': 2,
          'zz-fixture.d.ts "url".URL': 2,
        },
      },
      web: ['AbortSignal', 'Response', 'URL', 'document', 'fetch', 'performance', 'setTimeout'],
    });
  }, 120_000);

  it('Node 专有的用法与登记的一处不差，用到的 Web 标准全局与登记的一个不差', () => {
    const files = sourceFiles().filter(file => pure.includes(packageOf(file)));
    const { node, web } = scan(options => ts.createProgram(files, options), files);
    expect(node, '多出来的换成标准写法，少了的从登记里减掉').toEqual(DEBTS);
    expect(web).toEqual(WEB_GLOBALS);
  }, 120_000);

  it('依赖只有内核、core 与同样只用标准 JS 的包，别的登记过', () => {
    const allowed = new Set(['kernel', 'core', ...pure].map(name => `@aalis/${name}`));
    const others = pure.map(name => {
      const pkg = JSON.parse(readFileSync(join(PACKAGES, name, 'package.json'), 'utf-8')) as Record<string, object>;
      const names = [pkg.dependencies, pkg.optionalDependencies, pkg.peerDependencies].flatMap(deps =>
        Object.keys(deps ?? {}),
      );
      return [name, names.filter(dep => !allowed.has(dep))] as const;
    });
    expect(Object.fromEntries(others.filter(([, names]) => names.length > 0))).toEqual(OTHER_DEPENDENCIES);
  });

  it('名字带 node 的工具包确实用着 Node', () => {
    const named = packages.filter(name => name.startsWith('util-node-') || MISNAMED.includes(name));
    const files = sourceFiles().filter(file => named.includes(packageOf(file)));
    const { node } = scan(options => ts.createProgram(files, options), files);
    expect(Object.keys(node).sort()).toEqual(named);
  }, 120_000);
});
