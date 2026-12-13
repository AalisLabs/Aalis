import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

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

// 重新导入给模块地址加的代号是一个查询参数，插件自己引模块时带的查询参数要原样留着
describe('重新导入：插件自己的查询参数（真实子进程）', () => {
  let base: string;

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'aalis-fresh-query-'));
  });

  afterAll(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('同一个文件按不同的查询参数导入的两份，重新导入之后仍是两份', () => {
    const dir = join(base, 'query');
    mkdirSync(dir);
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'zz-query', type: 'module', main: 'index.js', keywords: ['aalis-plugin'] }),
    );
    writeFileSync(join(dir, 'part.js'), 'export default {};\n');
    writeFileSync(
      join(dir, 'index.js'),
      [
        "import left from './part.js?reload=left';",
        "import right from './part.js?reload=right';",
        "export default { name: 'zz-query', apply() {}, distinct: left !== right };",
      ].join('\n'),
    );
    const providers = pathToFileURL(join(repoRoot, 'packages', 'runtime', 'src', 'providers.ts')).href;
    const script = [
      `const { createFsPluginLoader } = await import(${JSON.stringify(providers)});`,
      'const logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => logger };',
      `const loader = createFsPluginLoader(${JSON.stringify(base)});`,
      'const [desc] = await loader.discover(logger);',
      'const first = await loader.load(desc, logger);',
      'const second = await loader.reload(desc, logger);',
      'console.log(JSON.stringify([first.distinct, second.distinct]));',
    ].join('\n');
    const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: repoRoot,
      encoding: 'utf-8',
      timeout: 20_000,
    });
    if (run.status !== 0) throw new Error(`子进程没有跑完：${run.stderr}`);
    expect(JSON.parse(run.stdout)).toEqual([true, true]);
  });
});
