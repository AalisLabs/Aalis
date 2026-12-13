// 安装集之外的插件目录的探针（test/runtime/plugin-directories.test.ts 经 tsx 启动）：模块解析钩子在用例运行器里
// 不生效（它接管了动态 import），所以放在真实的进程里跑。在参数给的空目录里建一个安装集与一个插件目录，把看到的以一行
// JSON 写到 stdout。这里的 `@aalis/core`、`@aalis/zz-contract`、`@aalis/zz-dup`、`plain-lib` 都是现建的假包，只用来看解析到了哪一份。
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { PluginDefinition } from '../../packages/core/src/index.js';
import { createNodeModulesPluginLoader } from '../../packages/runtime/src/node-modules-loader.js';
import { withPluginDirectories } from '../../packages/runtime/src/plugin-directories.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 真实路径：加载器交回的包目录是解开符号链接之后的，下面按目录认包
const base = realpathSync(process.argv[2] as string);
const logger = silentLogger();
const app = join(base, 'app');
const pluginDir = join(base, 'data', 'plugins');

function writePackage(dir: string, manifest: Record<string, unknown>, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '1.0.0', type: 'module', ...manifest }));
  for (const [file, source] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true });
    writeFileSync(join(dir, file), source);
  }
}
const lib = (dir: string, name: string, source: string) =>
  writePackage(dir, { name, main: 'index.js' }, { 'index.js': source });
const plugin = (dir: string, name: string, files: Record<string, string>) =>
  writePackage(dir, { name, main: 'dist/index.js', keywords: ['aalis-plugin'] }, files);
const bare = (name: string) => `export default { name: ${JSON.stringify(name)}, apply() {} };\n`;

// ── 安装集：两个装好的插件；core 从根上解析得到，契约包只是 zz-hosted 的依赖，从根上解析不到 ──
// 包清单里的 #local 与目录里的插件自己的包内别名同名：别名不该被引到这里来
writePackage(
  app,
  { name: 'app', dependencies: { 'zz-hosted': '1.0.0', 'zz-taken': '1.0.0' }, imports: { '#local': './inner.js' } },
  {},
);
lib(join(app, 'node_modules', '@aalis', 'core'), '@aalis/core', "export const core = { from: 'host' };\n");
// zz-hosted 自己的 node_modules 里另有一份 zz-dup，与安装集根上那份不是同一份：它引到的应是自己那份
lib(join(app, 'node_modules', '@aalis', 'zz-dup'), '@aalis/zz-dup', "export const dup = 'root';\n");
plugin(join(app, 'node_modules', 'zz-hosted'), 'zz-hosted', {
  'dist/index.js': "import { dup } from '@aalis/zz-dup';\nexport default { name: 'zz-hosted', apply() {}, dup };\n",
});
lib(
  join(app, 'node_modules', 'zz-hosted', 'node_modules', '@aalis', 'zz-dup'),
  '@aalis/zz-dup',
  "export const dup = 'nested';\n",
);
lib(
  join(app, 'node_modules', 'zz-hosted', 'node_modules', '@aalis', 'zz-contract'),
  '@aalis/zz-contract',
  "export const contract = { from: 'host' };\n",
);
plugin(join(app, 'node_modules', 'zz-taken'), 'zz-taken', { 'dist/index.js': bare('zz-taken') });
// 安装集根上与目录里的插件自己文件夹里各有一份 plain-lib：用哪一份由接目录时给的规则定
lib(join(app, 'node_modules', 'plain-lib'), 'plain-lib', "export const plain = 'host';\n");
// 安装集根上一个与目录里的插件的内部文件同名的文件：相对路径不该被引到这里来
writeFileSync(join(app, 'inner.js'), "export const inner = 'host root file';\n");

// ── 目录里的插件：自己文件夹里另有一份 core（不该用到）与一个私有依赖 ──
const mine = join(pluginDir, 'mine');
plugin(mine, 'zz-mine', {
  'dist/index.js': [
    "import { core } from '@aalis/core';",
    "import { contract } from '@aalis/zz-contract';",
    "import { priv } from 'private-lib';",
    "import { plain } from 'plain-lib';",
    "import { inner } from './inner.js';",
    `import ${JSON.stringify(join(mine, 'dist', 'inner.js'))};`,
    "import { sep } from 'node:path';",
    "export default { name: 'zz-mine', apply() {}, core, contract, priv, plain, inner, sep };",
  ].join('\n'),
  'dist/inner.js': "export const inner = 'v1';\n",
});
lib(join(mine, 'node_modules', '@aalis', 'core'), '@aalis/core', "export const core = { from: 'her own copy' };\n");
lib(join(mine, 'node_modules', 'plain-lib'), 'plain-lib', "export const plain = 'her folder';\n");
lib(
  join(mine, 'node_modules', 'private-lib'),
  'private-lib',
  "import { core } from '@aalis/core';\nexport const priv = { from: 'her folder', core };\n",
);
// 与安装集里的插件同名的一份
plugin(join(pluginDir, 'taken'), 'zz-taken', { 'dist/index.js': bare('zz-taken') });
// 符号链接的子目录：真目录在别处
plugin(join(base, 'elsewhere', 'linked'), 'zz-linked', { 'dist/index.js': bare('zz-linked') });
symlinkSync(join(base, 'elsewhere', 'linked'), join(pluginDir, 'linked'));
// 入口所在的 dist 是指到外面的符号链接
writePackage(join(base, 'elsewhere', 'out-dist'), { name: 'out-dist' }, { 'index.js': bare('zz-entry-out') });
plugin(join(pluginDir, 'entry-out'), 'zz-entry-out', {});
symlinkSync(join(base, 'elsewhere', 'out-dist'), join(pluginDir, 'entry-out', 'dist'));
// 入口在里面，它引的一个文件是指到外面的符号链接
writeFileSync(join(base, 'elsewhere', 'outside.js'), 'export const outside = 1;\n');
plugin(join(pluginDir, 'module-out'), 'zz-module-out', {
  'dist/index.js': `import './outside.js';\n${bare('zz-module-out')}`,
});
symlinkSync(join(base, 'elsewhere', 'outside.js'), join(pluginDir, 'module-out', 'dist', 'outside.js'));
// 另一个数据目录：宿主的加载器一个插件也没交来时
const soloDir = join(base, 'data-solo', 'plugins');
writePackage(
  join(soloDir, 'solo'),
  { name: 'zz-solo', main: 'dist/index.js', keywords: ['aalis-plugin'], imports: { '#local': './dist/inner.js' } },
  {
    'dist/index.js': [
      "import { core } from '@aalis/core';",
      "import { plain } from 'plain-lib';",
      "import { inner } from './inner.js';",
      "import { inner as aliased } from '#local';",
      "export default { name: 'zz-solo', apply() {}, core, plain, inner, aliased };",
    ].join('\n'),
    'dist/inner.js': "export const inner = 'solo';\n",
  },
);
lib(join(soloDir, 'solo', 'node_modules', 'plain-lib'), 'plain-lib', "export const plain = 'her folder';\n");

interface Mine {
  core: object & { from: string };
  contract: { from: string };
  priv: { from: string; core: object };
  plain: string;
  inner: string;
}

// 这个安装集里的 core 是假包：告诉按安装集解析的加载器宿主的 core 就是它，否则它按真的那份核对、拒载 zz-hosted
const hostCoreDir = join(app, 'node_modules', '@aalis', 'core');
const loader = withPluginDirectories(createNodeModulesPluginLoader(app, { hostCoreDir }), app);
// 接目录的一方给的规则：这里只有 @aalis 打头的包与宿主共用一份；问过它的说明符都记下
const asked: string[] = [];
const aalisOnly = (specifier: string): boolean => {
  asked.push(specifier);
  return specifier.startsWith('@aalis/');
};
const attached = loader.attach(pluginDir, aalisOnly);
const discovered = await loader.discover(logger);
const byDir = (dir: string) => discovered.find(d => d.metadata?.dir === dir);
const mineDesc = byDir(mine);
const hostedDesc = discovered.find(d => d.name === 'zz-hosted');
if (!mineDesc || !hostedDesc || !loader.reload) throw new Error('没有发现 zz-mine 或 zz-hosted，或加载器没有 reload');

const first = await loader.load(mineDesc, logger);
const hosted = await loader.load(hostedDesc, logger);
const hostCore = (await import(pathToFileURL(join(hostCoreDir, 'index.js')).href)).core;
writeFileSync(join(mine, 'dist', 'inner.js'), "export const inner = 'v2';\n");
const second = await loader.reload(mineDesc, logger);
const [a, b] = [first as unknown as Mine, second as unknown as Mine];

/** 导入一个包，交回它没成的原因；成了为 null */
async function refusal(name: string): Promise<string | null> {
  const desc = discovered.find(d => d.name === name);
  if (!desc) return '没有发现';
  return loader.load(desc, logger).then(
    () => null,
    (err: Error) => err.message,
  );
}
const refused = { entry: await refusal('zz-entry-out'), module: await refusal('zz-module-out') };

// 这个目录的规则是所有的包都与宿主共用
const solo = withPluginDirectories({ discover: async () => [], load: async () => null }, app);
solo.attach(soloDir, () => true);
const [soloDesc] = await solo.discover(logger);
if (!soloDesc) throw new Error('没有发现 zz-solo');
const soloSees = (await solo.load(soloDesc, logger)) as unknown as Pick<Mine, 'core' | 'plain' | 'inner'> & {
  aliased: string;
};

// 同一个加载器上另接一个目录：定义按导入它的那个目录认
const heldByOther = loader.attach(soloDir, () => false).holds(first as PluginDefinition);
// 摘掉之后：发现不再看它，先前发现的描述符不再导入，这个目录的解析钩子不再管（引到目录之外的模块照常导入）；
// 再接上同一个目录是新的一次，先前那一次导入的定义不算它的
const held = [first, second, hosted].map(definition => attached.holds(definition as PluginDefinition));
// 来源撤掉了没有：目录里导入的看它的目录还接着没有，宿主的加载器导入的问宿主的加载器（这里它没有 stale）
const staleNow = () => [first, hosted].map(definition => loader.stale?.(definition as PluginDefinition));
const stale = { attached: staleNow(), detached: [] as unknown[], again: [] as unknown[] };
attached.detach();
stale.detached = staleNow();
const afterDetach = {
  discovered: (await loader.discover(logger)).map(d => d.name),
  load: await refusal('zz-mine'),
  escapes: await import(`${pathToFileURL(join(pluginDir, 'module-out', 'dist', 'index.js')).href}?after-detach`).then(
    () => true,
    (err: Error) => err.message,
  ),
};
const again = loader.attach(pluginDir, aalisOnly);
const heldAgain = again.holds(first as PluginDefinition);
stale.again = staleNow();

process.stdout.write(
  `${JSON.stringify({
    // 先安装集的、再目录里的；同名的两份都在，占名归前一份由发现驱动定
    discovered: discovered.map(d => d.name),
    first: { core: a.core.from, contract: a.contract.from, priv: a.priv.from, plain: a.plain, inner: a.inner },
    // 规则被问到的说明符：只有包名，相对路径、绝对路径与 Node 内置模块不问
    asked: [...new Set(asked)].sort(),
    // 目录里的插件与它私有依赖引到的 core，都是安装集里那一份
    coreIsHostCopy: a.core === hostCore && a.priv.core === hostCore,
    // 重新导入之后包内文件是新的，宿主的包仍是同一份
    second: { inner: b.inner, sameHostPackages: b.core === hostCore && b.contract === a.contract },
    held,
    heldByOther,
    afterDetach,
    heldAgain,
    stale,
    // Node 内置模块照常
    builtin: typeof (first as unknown as { sep: unknown }).sep,
    // 经符号链接指到目录之外的不装
    refused,
    // 钩子只管目录里的模块：安装集里的插件照常解析到它自己那份
    hostedSees: (hosted as unknown as { dup: string }).dup,
    // 宿主的加载器没交来插件时，从安装集根上解析
    soloCoreIsHostCopy: soloSees.core === hostCore,
    // 规则说都共用时：包取宿主那一份，相对路径与包内别名照常是包内的文件
    solo: { plain: soloSees.plain, inner: soloSees.inner, aliased: soloSees.aliased },
  })}\n`,
);
