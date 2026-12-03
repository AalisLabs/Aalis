// 加载器重新导入的探针（test/runtime/loader-fresh-import.test.ts 经 tsx 启动）：要看的是 Node 自己的模块缓存，
// 用例运行器接管了动态 import，在它里面看不到，所以放在真实的进程里跑。
// 在参数给的空目录里建一个安装集，两个加载器各有两个 ES 模块插件包（一个在安装集的 node_modules 里，一个是指向别处的
// 符号链接），各走一遍「导入、改盘上的文件、重新导入」，把每一步读到的内容以一行 JSON 写到 stdout。
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DefaultLogger } from '../../packages/core/src/index.js';
import { createNodeModulesPluginLoader } from '../../packages/runtime/src/node-modules-loader.js';
import type { PluginLoader } from '../../packages/runtime/src/plugin-discovery.js';
import { createFsPluginLoader } from '../../packages/runtime/src/providers.js';

/** 夹具插件的定义：把包内各文件与包外依赖导出的东西挂在定义上，据此看每一份来自哪一次导入 */
interface Probe {
  inner: string;
  nested: string;
  shared: object;
  lazy(): Promise<string>;
}

const [base] = process.argv.slice(2) as [string];
const modules = join(base, 'proj', 'node_modules');
const logger = new DefaultLogger('myapp:loader');

function writeLib(dir: string, name: string, source: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name, version: '1.0.0', type: 'module', main: 'index.js' }),
  );
  writeFileSync(join(dir, 'index.js'), source);
}

/** 包内三个文件的内容换成 `version`：入口引用的、包目录里嵌着的私有依赖、调用时才导入的 */
function writeVersion(dir: string, version: string): void {
  writeFileSync(join(dir, 'dist', 'inner.js'), `export const inner = ${JSON.stringify(version)};\n`);
  writeFileSync(join(dir, 'dist', 'lazy.js'), `export const text = ${JSON.stringify(version)};\n`);
  writeLib(
    join(dir, 'node_modules', 'private-lib'),
    'private-lib',
    `export const nested = ${JSON.stringify(version)};\n`,
  );
}

/** 建一个插件包，交回它的真实目录。`linked` 时真目录在安装集之外、node_modules 里是指向它的符号链接 */
function writePlugin(name: string, linked: boolean): string {
  const dir = linked ? join(base, 'elsewhere', name) : join(modules, name);
  mkdirSync(join(dir, 'dist'), { recursive: true });
  if (linked) symlinkSync(dir, join(modules, name));
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name, version: '1.0.0', type: 'module', main: 'dist/index.js', keywords: ['aalis-plugin'] }),
  );
  writeFileSync(
    join(dir, 'dist', 'index.js'),
    [
      "import { inner } from './inner.js';",
      "import { nested } from 'private-lib';",
      "import { shared } from 'installed-plain-shared';",
      `export default { name: ${JSON.stringify(name)}, apply() {}, inner, nested, shared,`,
      "  lazy: () => import('./lazy.js').then(m => m.text) };",
    ].join('\n'),
  );
  writeVersion(dir, 'v1');
  return dir;
}

async function importOnce(loader: PluginLoader, name: string, fresh: boolean): Promise<Probe> {
  const desc = (await loader.discover(logger)).find(d => d.name === name);
  if (!desc || !loader.reload) throw new Error(`${name} 未被发现，或加载器没有 reload`);
  const definition = await (fresh ? loader.reload(desc, logger) : loader.load(desc, logger));
  if (!definition) throw new Error(`${name} 没有导入成插件定义`);
  return definition as unknown as Probe;
}

/** 一个加载器对一个包：导入，改成 v2 重新导入，改成 v3 再重新导入 */
async function observe(loader: PluginLoader, name: string, linked: boolean) {
  const dir = writePlugin(name, linked);
  const first = await importOnce(loader, name, false);
  const firstLazy = await first.lazy();
  writeVersion(dir, 'v2');
  const second = await importOnce(loader, name, true);
  const secondLazy = await second.lazy();
  writeVersion(dir, 'v3');
  const third = await importOnce(loader, name, true);
  return {
    first: [first.inner, first.nested, firstLazy],
    second: [second.inner, second.nested, secondLazy],
    third: [third.inner, third.nested, await third.lazy()],
    // 原来那一份导入过的文件不随盘上的改动变
    firstLazyAfterwards: await first.lazy(),
    sharedIsOne: second.shared === first.shared && third.shared === first.shared,
  };
}

// 包外的共用依赖。目录名以其中一个插件包的目录名打头：包目录按整段路径认，名字打头相同的另一个包不算在内
const shared = join(modules, 'installed-plain-shared');
writeLib(shared, 'installed-plain-shared', 'export const shared = {};\n');
// 符号链接的包从真实路径上方的 node_modules 解析共用依赖：指到同一份
mkdirSync(join(base, 'elsewhere', 'node_modules'), { recursive: true });
symlinkSync(shared, join(base, 'elsewhere', 'node_modules', 'installed-plain-shared'));
const names = ['installed-plain', 'installed-linked', 'scanned-plain', 'scanned-linked'];
writeFileSync(
  join(base, 'proj', 'package.json'),
  JSON.stringify({ name: 'proj', dependencies: Object.fromEntries(names.map(name => [name, '1.0.0'])) }),
);

const installed = createNodeModulesPluginLoader(join(base, 'proj'));
const scanned = createFsPluginLoader(modules);
process.stdout.write(
  `${JSON.stringify({
    'installed-plain': await observe(installed, 'installed-plain', false),
    'installed-linked': await observe(installed, 'installed-linked', true),
    'scanned-plain': await observe(scanned, 'scanned-plain', false),
    'scanned-linked': await observe(scanned, 'scanned-linked', true),
  })}\n`,
);
