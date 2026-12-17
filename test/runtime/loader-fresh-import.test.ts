import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { importPluginDefinition, withGeneration } from '../../packages/runtime/src/node-modules-loader.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 本文件里登记的解析钩子只多记一笔经过它的 `node:module` 解析，解析、登记与撤销都走 Node 的实现
const { passes } = vi.hoisted(() => ({ passes: vi.fn() }));
vi.mock('node:module', async importOriginal => {
  const mod = await importOriginal<typeof import('node:module')>();
  return {
    ...mod,
    registerHooks: vi.fn((options: Parameters<typeof mod.registerHooks>[0]) => {
      const { resolve: inner } = options;
      if (!inner) return mod.registerHooks(options);
      return mod.registerHooks({
        ...options,
        resolve(specifier, context, next) {
          if (specifier === 'node:module') passes();
          return inner(specifier, context, next);
        },
      });
    }),
  };
});

const repoRoot = resolve(import.meta.dirname, '..', '..');

// 两个加载器的重新导入：这个包可能在本进程导入过，要的是盘上现在的那一份。看的是 Node 自己的模块缓存，
// 探针（test/fixtures/fresh-import-probe.ts）在真实的进程里跑一遍，这里按它交回的记录断言
describe('重新导入：包目录里的 ES 模块整份换新（真实子进程）', () => {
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

/** 经 tsx 起一个 Node 跑 `script`（ES 模块），交回它打到 stdout 的那一行 JSON */
function runScript(script: string): unknown {
  const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: repoRoot,
    encoding: 'utf-8',
    timeout: 20_000,
  });
  if (run.status !== 0) throw new Error(`子进程没有跑完：${run.stderr}`);
  return JSON.parse(run.stdout);
}

/** `dir` 下按 `files`（相对路径 → 内容）写文件 */
function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
}

// 重新导入给模块地址加的代号是一个查询参数，插件自己引模块时带的查询参数要原样留着
describe('重新导入：插件自己的查询参数（真实子进程）', () => {
  let base: string;
  /** 导入、把 inner.js 改成 v2、重新导入，两次各自读到的；两个 search 是入口与 `?flag` 那一份各自地址上的查询串 */
  let observed: Record<
    'first' | 'second',
    { distinct: boolean; inner: string; encoded: string; search: string; flagSearch: string }
  >;

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'aalis-fresh-query-'));
    const dir = join(base, 'query');
    writeFiles(dir, {
      'package.json': JSON.stringify({
        name: 'zz-query',
        type: 'module',
        main: 'index.js',
        keywords: ['aalis-plugin'],
      }),
      'part.js': 'export default {};\nexport const search = new URL(import.meta.url).search;\n',
      'named.js': "export { inner } from './inner.js';\n",
      'encoded.js': "export { inner } from './inner.js';\n",
      'inner.js': "export const inner = 'v1';\n",
      'index.js': [
        "import flag, { search as flagSearch } from './part.js?flag';",
        "import empty from './part.js?flag=';",
        // 插件自己写了与代号同名的查询参数，第二个的名字是百分号写法
        "import { inner } from './named.js?host-generation=x';",
        "import { inner as encoded } from './encoded.js?host%2Dgeneration=x';",
        'const search = new URL(import.meta.url).search;',
        "export default { name: 'zz-query', apply() {}, distinct: flag !== empty, inner, encoded, search, flagSearch };",
      ].join('\n'),
    });
    const fsLoader = pathToFileURL(join(repoRoot, 'packages', 'runtime', 'src', 'fs-loader.ts')).href;
    observed = runScript(
      [
        "import { writeFileSync } from 'node:fs';",
        `const { createFsPluginLoader } = await import(${JSON.stringify(fsLoader)});`,
        'const logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => logger };',
        `const loader = createFsPluginLoader(${JSON.stringify(base)});`,
        'const [desc] = await loader.discover(logger);',
        'const pick = ({ name, apply, ...observed }) => observed;',
        'const first = pick(await loader.load(desc, logger));',
        `writeFileSync(${JSON.stringify(join(dir, 'inner.js'))}, "export const inner = 'v2';\\n");`,
        'const second = pick(await loader.reload(desc, logger));',
        'console.log(JSON.stringify({ first, second }));',
      ].join('\n'),
    ) as typeof observed;
  });

  afterAll(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('同一个文件按 `?flag` 与 `?flag=` 导入的两份，重新导入之后仍是两份', () => {
    expect([observed.first.distinct, observed.second.distinct]).toEqual([true, true]);
  });

  it('插件自己写的与代号同名的查询参数（名字是百分号写法的也算）换成这一代的代号：经它引的包内文件同样读盘上现在的', () => {
    expect(observed.first).toMatchObject({ inner: 'v1', encoded: 'v1' });
    expect(observed.second).toMatchObject({ inner: 'v2', encoded: 'v2' });
  });

  it('地址的查询串只在末尾多出代号这一项，插件自己的查询参数原文留着', () => {
    expect(observed.first).toMatchObject({ search: '', flagSearch: '?flag' });
    expect(observed.second.search).toMatch(/^\?host-generation=[^&]+$/);
    expect(observed.second.flagSearch).toMatch(/^\?flag&host-generation=[^&]+$/);
  });

  // 子进程经 tsx 跑，tsx 自己会把查询串里第二个问号之后的截掉，到不了加载器：这一种直接对着给地址带代号的函数查
  it('名字以问号打头的查询参数（`?host-generation`）不是代号，原文留着', () => {
    expect(withGeneration('file:///p/part.js?a=1&?host-generation=x', '7')).toBe(
      'file:///p/part.js?a=1&?host-generation=x&host-generation=7',
    );
  });
});

// CommonJS 模块按文件名记在 require 的缓存里，地址带不带代号都是同一份
describe('重新导入：CommonJS 入口（真实子进程）', () => {
  let base: string;

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'aalis-fresh-cjs-'));
  });

  afterAll(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('入口与它 require 的包内文件读盘上现在的，包目录之外的依赖仍是同一份', () => {
    const proj = join(base, 'proj');
    const plugin = join(proj, 'node_modules', 'zz-cjs');
    /** 入口是 .cjs，它引的包内文件是没声明 "type": "module" 的 .js：两种都是 CommonJS */
    const version = (v: string) => ({
      'index.cjs': [
        `const entry = ${JSON.stringify(v)};`,
        "const { inner } = require('./inner.js');",
        "module.exports = { name: 'zz-cjs', apply() {}, entry, inner, shared: require('zz-cjs-shared') };",
      ].join('\n'),
      'inner.js': `exports.inner = ${JSON.stringify(v)};\n`,
    });
    writeFiles(proj, { 'package.json': JSON.stringify({ name: 'proj', dependencies: { 'zz-cjs': '1.0.0' } }) });
    writeFiles(plugin, {
      'package.json': JSON.stringify({ name: 'zz-cjs', main: 'index.cjs', keywords: ['aalis-plugin'] }),
      ...version('v1'),
    });
    // 包外的依赖，目录名以插件包的目录名打头：包目录按整段路径认，名字打头相同的另一个包不算在内
    writeFiles(join(proj, 'node_modules', 'zz-cjs-shared'), {
      'package.json': JSON.stringify({ name: 'zz-cjs-shared', main: 'index.js' }),
      'index.js': 'module.exports = {};\n',
    });
    const loaderSource = pathToFileURL(join(repoRoot, 'packages', 'runtime', 'src', 'node-modules-loader.ts')).href;
    const observed = runScript(
      [
        "import { writeFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        `const { createNodeModulesPluginLoader } = await import(${JSON.stringify(loaderSource)});`,
        'const logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => logger };',
        `const loader = createNodeModulesPluginLoader(${JSON.stringify(proj)});`,
        'const [desc] = await loader.discover(logger);',
        'const first = await loader.load(desc, logger);',
        `for (const [file, content] of Object.entries(${JSON.stringify(version('v2'))})) {`,
        `  writeFileSync(join(${JSON.stringify(plugin)}, file), content);`,
        '}',
        'const second = await loader.reload(desc, logger);',
        'console.log(JSON.stringify({',
        '  first: [first.entry, first.inner],',
        '  second: [second.entry, second.inner],',
        '  sharedIsOne: second.shared === first.shared,',
        '}));',
      ].join('\n'),
    );
    expect(observed).toEqual({ first: ['v1', 'v1'], second: ['v2', 'v2'], sharedIsOne: true });
  });
});

describe('重新导入：包目录已经不在', () => {
  it('导入失败，进程里不留下解析钩子：失败几次都一样', async () => {
    const dir = join(tmpdir(), 'aalis-fresh-gone', 'pkg');
    const desc = { name: 'zz-gone', source: join(dir, 'index.js'), metadata: { dir } };
    const registered = vi.mocked(registerHooks);
    registered.mockClear();
    try {
      for (let i = 0; i < 2; i++) {
        await expect(importPluginDefinition(desc, undefined, silentLogger(), true)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      }
      passes.mockClear();
      createRequire(import.meta.url).resolve('node:module');
      expect(passes).not.toHaveBeenCalled();
    } finally {
      for (const hooks of registered.mock.results) if (hooks.type === 'return') hooks.value.deregister();
    }
  });
});
