import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConfigStore } from '../../packages/core/src/config-store.js';
import {
  App,
  createHost,
  definePlugin,
  defineService,
  type Logger,
  lifecycle,
  type PluginDefinition,
  type PluginDirectory,
  type PluginSourceService,
  pluginSource,
  provide,
  services,
} from '../../packages/core/src/index.js';
import {
  createPluginDiscovery,
  type PluginDescriptor,
  type PluginLoader,
} from '../../packages/core/src/plugin-discovery.js';
import {
  attachPluginDirectory,
  directorySync,
  withPluginDirectories,
} from '../../packages/runtime/src/plugin-directories.js';
import { NO_CONFIG_SYNC } from '../fixtures/app.js';
import { deferred } from '../helpers/deferred.js';
import { macrotask } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 安装集之外的插件目录：宿主把它接成原加载器之后的插件来源，接它的一方叫宿主把目录与登记对一遍。

const repoRoot = resolve(import.meta.dirname, '..', '..');

// 装载要看 Node 自己的模块解析，探针（test/fixtures/plugin-directories-probe.ts）在真实的进程里跑一遍，这里按它交回的记录断言
describe('从接着的目录装载（真实子进程）', () => {
  let base: string;
  let observed: Record<string, unknown>;

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'aalis-plugin-dirs-'));
    const probe = join(repoRoot, 'test', 'fixtures', 'plugin-directories-probe.ts');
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

  it('先交安装集里的插件，再交目录下的真实子目录；符号链接的子目录不算', () => {
    expect(observed.discovered).toEqual([
      'zz-hosted',
      'zz-taken',
      'zz-entry-out',
      'zz-mine',
      'zz-module-out',
      'zz-taken',
    ]);
  });

  // 探针接目录时给的规则：只有 @aalis 打头的包与宿主共用
  it('规则说共用的包是宿主那一份：安装集根上的，或只有宿主的插件才解析得到的，自己文件夹里那份不用；规则说不共用的取自己文件夹里的', () => {
    expect(observed.first).toEqual({
      core: 'host',
      contract: 'host',
      priv: 'her folder',
      plain: 'her folder',
      inner: 'v1',
    });
    expect(observed.coreIsHostCopy).toBe(true);
    expect(observed.builtin).toBe('string');
  });

  it('规则只被问到包名：相对路径、绝对路径与 Node 内置模块不问', () => {
    expect(observed.asked).toEqual(['@aalis/core', '@aalis/zz-contract', 'plain-lib', 'private-lib']);
  });

  it('规则说都共用时：安装集根上有的包取宿主那一份，相对路径与包内别名照常是包内的文件', () => {
    expect(observed.solo).toEqual({ plain: 'host', inner: 'solo', aliased: 'solo' });
  });

  // 接目录的一方管得住往目录里写；里面的链接指到外面时，改链接指向的文件不经这道管束，所以不能装
  it('入口或包内引的模块经符号链接落到目录之外的不装，原因写明落到了哪', () => {
    const refused = observed.refused as { entry: string; module: string };
    expect(refused.entry).toMatch(
      /^插件 "zz-entry-out" 的入口不在 .*data\/plugins 里（.*elsewhere\/out-dist\/index\.js）/,
    );
    expect(refused.module).toMatch(/引的 "\.\/outside\.js" 不在这个目录里（.*elsewhere\/outside\.js）/);
  });

  it('钩子只管目录里的模块：安装集里的插件引同名的包，仍是它自己解析到的那份', () => {
    expect(observed.hostedSees).toBe('nested');
  });

  it('宿主的加载器一个插件也没交来时，目录里的插件引的 @aalis 包从安装集根上解析', () => {
    expect(observed.soloCoreIsHostCopy).toBe(true);
  });

  it('重新导入目录里的插件：包内文件读盘上现在的，宿主的包仍是同一份', () => {
    expect(observed.second).toEqual({ inner: 'v2', sameHostPackages: true });
  });

  it('认得出一份定义是不是从这个目录导入出来的；同一个加载器上另接的目录不认', () => {
    expect(observed.held).toEqual([true, true, false]);
    expect(observed.heldByOther).toBe(false);
  });

  it('摘掉之后发现不再看它，先前从它发现的包不再导入，它的解析钩子不再管；再接上同一个目录是新的一次，先前那一次导入的定义不算它的', () => {
    const after = observed.afterDetach as { discovered: string[]; load: string; escapes: unknown };
    // 另接的那个目录还在
    expect(after.discovered).toEqual(['zz-hosted', 'zz-taken', 'zz-solo']);
    expect(after.load).toMatch(/^插件 "zz-mine" 所在的目录 .*data\/plugins 已不是插件来源，不装载$/);
    expect(after.escapes).toBe(true);
    expect(observed.heldAgain).toBe(false);
  });

  // 各组两项：目录里导入的定义、宿主的加载器导入的定义（这里它没有 stale，不受接目录、摘目录影响）
  it('目录里导入的定义：目录摘掉之后算来源撤掉了，再接上同一个目录也仍算撤掉', () => {
    expect(observed.stale).toEqual({ attached: [false, false], detached: [true, false], again: [true, false] });
  });
});

// 目录里的模块引包经接目录时登记的解析钩子，钩子只在真实的进程里生效：在临时目录里建一个安装集与几个插件目录（其中有一个套着
// 另一个的），经 tsx 起一个 Node 接上目录、装载里面的插件，交回规则被问到的说明符与装载的结果
describe('目录里的模块引包（真实子进程）', () => {
  let base: string;
  let observed: {
    asked: string[];
    own: unknown;
    refused: unknown;
    nested: unknown[];
    askedOuter: string[];
    overlapped: unknown;
  };

  beforeAll(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-plugin-dirs-resolve-')));
    const write = (file: string, content: string): void => {
      mkdirSync(join(base, file, '..'), { recursive: true });
      writeFileSync(join(base, file), content);
    };
    const pkg = (dir: string, manifest: Record<string, unknown>, source: string): void => {
      write(`${dir}/package.json`, JSON.stringify({ type: 'module', main: 'index.js', ...manifest }));
      write(`${dir}/index.js`, source);
    };
    write('app/package.json', JSON.stringify({ name: 'app' }));
    // 规则说共用、安装集里没有的两个包：own-lib 在插件自己的文件夹里，out-lib 只在插件目录之外（它的上一层）
    pkg(
      'data/plugins/own',
      { name: 'zz-own', keywords: ['aalis-plugin'] },
      "import 'path';\nimport { own } from 'own-lib';\nexport default { name: 'zz-own', apply() {}, own };\n",
    );
    pkg('data/plugins/own/node_modules/own-lib', { name: 'own-lib' }, "export const own = 'her folder';\n");
    pkg(
      'data/plugins/out',
      { name: 'zz-out', keywords: ['aalis-plugin'] },
      "import 'out-lib';\nexport default { name: 'zz-out', apply() {} };\n",
    );
    pkg('data/node_modules/out-lib', { name: 'out-lib' }, 'export {};\n');
    // 一个接着的目录套着另一个：里层的规则说不共用，外层的说共用。dual-lib 宿主有一份，里层的两个插件各自文件夹里也有一份
    pkg('app/node_modules/dual-lib', { name: 'dual-lib' }, "export const dual = 'host';\n");
    for (const [dir, name] of [
      ['data/plugins/inner/first', 'zz-inner-first'],
      ['data/more/inner/second', 'zz-inner-second'],
    ]) {
      pkg(
        dir,
        { name, keywords: ['aalis-plugin'] },
        `import { dual } from 'dual-lib';\nexport default { name: '${name}', apply() {}, dual };\n`,
      );
      pkg(`${dir}/node_modules/dual-lib`, { name: 'dual-lib' }, "export const dual = 'her folder';\n");
    }
    // 规则说共用、只有从安装集里的一个插件包才解析得到的包
    pkg('hosted/node_modules/hosted-lib', { name: 'hosted-lib' }, "export const lib = 'host';\n");
    pkg(
      'data/late/late',
      { name: 'zz-late', keywords: ['aalis-plugin'] },
      "import { lib } from 'hosted-lib';\nexport default { name: 'zz-late', apply() {}, lib };\n",
    );
    const source = pathToFileURL(join(repoRoot, 'packages', 'runtime', 'src', 'plugin-directories.ts')).href;
    const script = [
      `const { withPluginDirectories } = await import(${JSON.stringify(source)});`,
      'const logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => logger };',
      'const asked = [];',
      'const primary = { discover: async () => [], load: async () => null };',
      `const loader = withPluginDirectories(primary, ${JSON.stringify(join(base, 'app'))});`,
      `loader.attach(${JSON.stringify(join(base, 'data', 'plugins'))}, specifier => {`,
      '  asked.push(specifier);',
      '  return true;',
      '});',
      // 里层后接与里层先接各一组
      `loader.attach(${JSON.stringify(join(base, 'data', 'plugins', 'inner'))}, () => false);`,
      `loader.attach(${JSON.stringify(join(base, 'data', 'more', 'inner'))}, () => false);`,
      'const askedOuter = [];',
      `loader.attach(${JSON.stringify(join(base, 'data', 'more'))}, specifier => {`,
      '  askedOuter.push(specifier);',
      '  return true;',
      '});',
      'const found = await loader.discover(logger);',
      'const load = name => loader.load(found.find(d => d.name === name), logger);',
      "const own = await load('zz-own').then(definition => definition.own, err => err.message);",
      "const refused = await load('zz-out').then(() => null, err => err.message);",
      'const nested = [];',
      "for (const name of ['zz-inner-first', 'zz-inner-second']) {",
      '  nested.push(await load(name).then(definition => definition.dual, err => err.message));',
      '}',
      // 两遍发现交叠：先开始的那一遍看到的是装上那个插件包之前的安装集，落定得晚
      'const slow = Promise.withResolvers();',
      `const hosted = [{ name: 'zz-hosted', source: '', metadata: { dir: ${JSON.stringify(join(base, 'hosted'))} } }];`,
      'const finds = [slow.promise, Promise.resolve(hosted)];',
      'const racing = withPluginDirectories(',
      '  { discover: () => finds.shift(), load: async () => null },',
      `  ${JSON.stringify(join(base, 'app'))},`,
      ');',
      `racing.attach(${JSON.stringify(join(base, 'data', 'late'))}, () => true);`,
      'const older = racing.discover(logger);',
      'const newer = await racing.discover(logger);',
      'slow.resolve([]);',
      'await older;',
      'const overlapped = await racing',
      "  .load(newer.find(d => d.name === 'zz-late'), logger)",
      '  .then(definition => definition.lib, err => err.message);',
      'console.log(',
      '  JSON.stringify({ asked: [...new Set(asked)].sort(), own, refused, nested, askedOuter, overlapped }),',
      ');',
    ].join('\n');
    const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: repoRoot,
      encoding: 'utf-8',
      timeout: 20_000,
    });
    if (run.status !== 0) throw new Error(`子进程没有跑完：${run.stderr}`);
    observed = JSON.parse(run.stdout) as typeof observed;
  });

  afterAll(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('不带 node: 前缀的内置模块也不问规则', () => {
    expect(observed.asked).toEqual(['out-lib', 'own-lib']);
  });

  it('规则说共用、宿主各处都解析不到的包，从插件自己的位置解析：取它自己文件夹里的，落到目录之外的照旧不装', () => {
    expect(observed.own).toBe('her folder');
    expect(observed.refused).toMatch(
      /模块 .*data\/plugins\/out\/index\.js 引的 "out-lib" 不在这个目录里（.*data\/node_modules\/out-lib\/index\.js）/,
    );
  });

  it('一个接着的目录套着另一个：里层目录里的模块按里层的规则走，外层的规则不被问到，先接哪个都一样', () => {
    expect(observed.nested).toEqual(['her folder', 'her folder']);
    expect(observed.askedOuter).toEqual([]);
  });

  it('两遍发现交叠、先开始的落定得晚：与宿主共用的包照后开始的那一遍发现到的安装集解析', () => {
    expect(observed.overlapped).toBe('host');
  });
});

describe('不在接着的目录里的包照旧交给宿主的加载器', () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  const logger = silentLogger();
  const desc: PluginDescriptor = { name: 'zz-hosted', source: 'mem' };
  function wrap(primary: Pick<PluginLoader, 'load' | 'reload' | 'stale'>) {
    const dir = mkdtempSync(join(tmpdir(), 'aalis-plugin-dirs-'));
    dirs.push(dir);
    const loader = withPluginDirectories({ discover: async () => [desc], ...primary }, dir);
    return { loader, dir };
  }

  /** 记下被调的是哪个方法、交不出定义的假方法 */
  const recording = (calls: string[], method: string) => async (d: PluginDescriptor) => {
    calls.push(`${method} ${d.name}`);
    return null;
  };

  it('load 交给它的 load，reload 交给它的 reload；接上一个空目录不改变发现到的', async () => {
    const calls: string[] = [];
    const { loader, dir } = wrap({ load: recording(calls, 'load'), reload: recording(calls, 'reload') });
    loader.attach(dir, () => false).detach();
    const attached = loader.attach(dir, () => false);
    expect(await loader.discover(logger)).toEqual([desc]);
    await loader.load(desc, logger);
    await loader.reload?.(desc, logger);
    expect(calls).toEqual(['load zz-hosted', 'reload zz-hosted']);
    attached.detach();
  });

  // 宿主按加载器有没有 reload 决定提不提供换代码：它重新导入不了时这一层照实不带，不拿它的 load 冒充
  it('它没有 reload 时这一层也没有 reload：包着它的宿主不提供换代码，它有时才提供', async () => {
    expect(wrap({ load: recording([], 'load') }).loader.reload).toBeUndefined();
    const offered: boolean[] = [];
    for (const reload of [undefined, recording([], 'reload')]) {
      const { loader } = wrap({ load: recording([], 'load'), ...(reload && { reload }) });
      const host = createHost({ config: { initial: {} }, logger: () => logger, loader });
      offered.push(host.app.bind({ services }).services.use.get(pluginSource)?.reload !== undefined);
      await host.shutdown();
    }
    expect(offered).toEqual([false, true]);
  });

  it('不是从接着的目录导入的定义，来源撤掉了没有照它的 stale 回答；它没有 stale 时算没撤掉', () => {
    const definition = definePlugin({ name: 'zz-hosted', apply() {} });
    const answers: boolean[] = [];
    for (const stale of [() => true, () => false, undefined]) {
      const { loader } = wrap({ load: recording([], 'load'), ...(stale && { stale }) });
      answers.push(loader.stale?.(definition) as boolean);
    }
    expect(answers).toEqual([true, false, false]);
  });

  it('接目录：相对路径、不存在的目录、已经接着的目录（经符号链接指到它的也算）都抛错', () => {
    const { loader, dir } = wrap({ load: recording([], 'load') });
    const none = () => false;
    expect(() => loader.attach('relative/plugins', none)).toThrow(/absolute/);
    expect(() => loader.attach(join(dir, 'missing'), none)).toThrow(/ENOENT/);
    const attached = loader.attach(dir, none);
    symlinkSync(dir, join(dir, 'alias'));
    expect(() => loader.attach(dir, none)).toThrow(/already attached/);
    expect(() => loader.attach(join(dir, 'alias'), none)).toThrow(/already attached/);
    attached.detach();
  });
});

// 对一遍：把目录下现在的插件包与上一遍记下的比，按差别调三个动作。目录是真的，动作与登记情况是替身。
// 改文件时都让大小变，指纹里的修改时间在同一毫秒里写两次分不出先后
describe('目录变了之后对一遍', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'aalis-plugin-dirs-sync-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const write = (file: string, content: string): void => {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), content);
  };
  /** 写一个插件包的包清单；入口缺省在 dist 里 */
  const manifest = (dir: string, name: string, main = 'dist/index.js'): void =>
    write(`${dir}/package.json`, JSON.stringify({ name, type: 'module', main, keywords: ['aalis-plugin'] }));
  /** 一个构建好的插件包 */
  const built = (dir: string, name: string): void => {
    manifest(dir, name);
    write(`${dir}/dist/index.js`, 'v1');
  };
  /**
   * 先对一遍记下基线，交回之后对一遍的函数，它交回那一遍调的动作。`registered` 是登记情况的替身：名字 → 登记着的是不是这个
   * 目录里这一份，没写的是没人登记；卸下的随之不再登记，用例在两遍之间改它表示别处登记了
   */
  async function baseline(registered: Record<string, boolean | undefined> = {}) {
    const calls: string[] = [];
    const record = (call: string) => async () => {
      calls.push(call);
    };
    const sync = directorySync(root, {
      holds: name => registered[name],
      held: () => Object.keys(registered).filter(name => registered[name]),
      rescan: record('rescan'),
      reload: name => record(`reload ${name}`)(),
      unload(name) {
        registered[name] = undefined;
        return record(`unload ${name}`)();
      },
    });
    await sync();
    /** 对一遍，交回这一遍调的动作 */
    return async () => {
      calls.length = 0;
      await sync();
      return [...calls].sort();
    };
  }

  it('新出现的包还解析不出入口（没构建）：不动；入口出来了才热扫描', async () => {
    const sync = await baseline();
    manifest('a', 'zz-a');
    write('a/src/index.ts', 'source');
    expect(await sync()).toEqual([]);
    write('a/dist/index.js', 'v1');
    expect(await sync()).toEqual(['rescan']);
  });

  it('登记着的这一份：入口所在目录里的文件或包清单变了就重新导入它；入口目录之外的文件变了不动', async () => {
    built('a', 'zz-a');
    built('b', 'zz-b');
    write('a/dist/deep/inner.js', 'v1');
    const sync = await baseline({ 'zz-a': true, 'zz-b': true });
    write('a/dist/deep/inner.js', 'v2 longer');
    expect(await sync()).toEqual(['reload zz-a']);
    write('a/src/index.ts', 'source');
    expect(await sync()).toEqual([]);
    write('a/package.json', JSON.stringify({ name: 'zz-a', main: 'dist/index.js', keywords: ['aalis-plugin'], v: 2 }));
    expect(await sync()).toEqual(['reload zz-a']);
    write('a/dist/added.js', 'new file');
    write('b/dist/index.js', 'v2 longer');
    expect(await sync()).toEqual(['reload zz-a', 'reload zz-b']);
  });

  it('入口就在包根的包：包目录里的文件都算，node_modules 里的不算', async () => {
    manifest('a', 'zz-a', 'index.js');
    write('a/index.js', 'v1');
    write('a/node_modules/dep/index.js', 'v1');
    const sync = await baseline({ 'zz-a': true });
    write('a/node_modules/dep/index.js', 'v2 longer');
    expect(await sync()).toEqual([]);
    write('a/lib/util.js', 'new file');
    expect(await sync()).toEqual(['reload zz-a']);
  });

  it('名字被别处来的同名插件占着：变了、删了都不动', async () => {
    built('a', 'zz-a');
    const sync = await baseline({ 'zz-a': false });
    write('a/dist/index.js', 'v2 longer');
    expect(await sync()).toEqual([]);
    rmSync(join(root, 'a'), { recursive: true });
    expect(await sync()).toEqual([]);
  });

  it('文件夹删了、包清单读不出、不再是这个名字或不再声明是插件：卸下登记着的这一份', async () => {
    for (const dir of ['a', 'b', 'c', 'd']) built(dir, `zz-${dir}`);
    const sync = await baseline({ 'zz-a': true, 'zz-b': true, 'zz-c': true, 'zz-d': true });
    rmSync(join(root, 'a'), { recursive: true });
    write('b/package.json', '{ 写坏了');
    manifest('c', 'zz-renamed');
    write('d/package.json', JSON.stringify({ name: 'zz-d', main: 'dist/index.js' }));
    // zz-renamed 是新名字、没人登记：热扫描
    expect(await sync()).toEqual(['rescan', 'unload zz-a', 'unload zz-b', 'unload zz-c', 'unload zz-d']);
    expect(await sync()).toEqual([]);
  });

  it('两个文件夹的包同名：算数的是排在前面的那一份（发现交出的第一份），后一份变了不动；前一份没了轮到后一份', async () => {
    built('a', 'zz-dup');
    built('b', 'zz-dup');
    const [first, second] = readdirSync(root) as [string, string];
    const sync = await baseline({ 'zz-dup': true });
    write(`${second}/dist/index.js`, 'v2 longer');
    expect(await sync()).toEqual([]);
    write(`${first}/dist/index.js`, 'v2 longer');
    expect(await sync()).toEqual(['reload zz-dup']);
    rmSync(join(root, first), { recursive: true });
    expect(await sync()).toEqual(['reload zz-dup']);
    rmSync(join(root, second), { recursive: true });
    expect(await sync()).toEqual(['unload zz-dup']);
  });

  // 这样的包装不上，热扫描是为了让发现记下拒载的原因
  it('包清单没写 name 的插件包入口出来了或变了：热扫描一次；没变的不再扫', async () => {
    const sync = await baseline();
    write('a/package.json', JSON.stringify({ main: 'index.js', keywords: ['aalis-plugin'] }));
    write('a/index.js', 'v1');
    expect(await sync()).toEqual(['rescan']);
    expect(await sync()).toEqual([]);
    write('a/index.js', 'v2 longer');
    expect(await sync()).toEqual(['rescan']);
    // 入口暂时没了（正在构建）：不扫
    rmSync(join(root, 'a', 'index.js'));
    expect(await sync()).toEqual([]);
  });

  it('不在了的包没人登记（上一遍就没装上）：不动', async () => {
    built('a', 'zz-a');
    const sync = await baseline();
    rmSync(join(root, 'a'), { recursive: true });
    expect(await sync()).toEqual([]);
  });

  it('别处的热扫描装上、这个目录还没对过就从盘上删掉的包：登记着的是这一份就卸下', async () => {
    const registered: Record<string, boolean | undefined> = {};
    const sync = await baseline(registered);
    built('a', 'zz-a');
    registered['zz-a'] = true;
    rmSync(join(root, 'a'), { recursive: true });
    expect(await sync()).toEqual(['unload zz-a']);
  });

  it('文件夹在但入口没了（正在构建）：不动；入口回来就重新导入', async () => {
    built('a', 'zz-a');
    const sync = await baseline({ 'zz-a': true });
    rmSync(join(root, 'a', 'dist'), { recursive: true });
    expect(await sync()).toEqual([]);
    write('a/dist/index.js', 'v2 longer');
    expect(await sync()).toEqual(['reload zz-a']);
  });

  it('上一遍没装上的包变了：再热扫描', async () => {
    built('a', 'zz-a');
    const sync = await baseline();
    expect(await sync()).toEqual([]);
    write('a/dist/index.js', 'v2 longer');
    expect(await sync()).toEqual(['rescan']);
  });

  it('符号链接的子目录不看', async () => {
    const sync = await baseline();
    const elsewhere = mkdtempSync(join(tmpdir(), 'aalis-plugin-dirs-sync-'));
    try {
      writeFileSync(join(elsewhere, 'package.json'), JSON.stringify({ name: 'zz-linked', keywords: ['aalis-plugin'] }));
      writeFileSync(join(elsewhere, 'index.js'), 'v1');
      symlinkSync(elsewhere, join(root, 'linked'));
      expect(await sync()).toEqual([]);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('入口目录里有读不了的子目录（与读到一半目录没了同一条路）：不动，也不当成不在了', async () => {
    built('a', 'zz-a');
    write('a/dist/deep/inner.js', 'v1');
    const sync = await baseline({ 'zz-a': true });
    /** 子目录读不了的时候对一遍 */
    const whileUnreadable = async (): Promise<string[]> => {
      chmodSync(join(root, 'a', 'dist', 'deep'), 0o000);
      try {
        return await sync();
      } finally {
        chmodSync(join(root, 'a', 'dist', 'deep'), 0o755);
      }
    };
    // 内容没变：读得了之后与原先记着的指纹比，还是没变
    expect(await whileUnreadable()).toEqual([]);
    expect(await sync()).toEqual([]);
    write('a/dist/index.js', 'v2 longer');
    expect(await whileUnreadable()).toEqual([]);
    expect(await sync()).toEqual(['reload zz-a']);
  });

  it('入口所在目录经符号链接落到接着的目录之外：只算包清单与入口文件，不进那个目录走', async () => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'aalis-plugin-dirs-sync-'));
    try {
      writeFileSync(join(elsewhere, 'index.js'), 'v1');
      writeFileSync(join(elsewhere, 'other.js'), 'v1');
      const sync = await baseline();
      manifest('a', 'zz-a');
      symlinkSync(elsewhere, join(root, 'a', 'dist'));
      expect(await sync()).toEqual(['rescan']);
      writeFileSync(join(elsewhere, 'other.js'), 'v2 longer');
      expect(await sync()).toEqual([]);
      writeFileSync(join(elsewhere, 'index.js'), 'v2 longer');
      expect(await sync()).toEqual(['rescan']);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('入口所在目录经符号链接落到同一个接着的目录里的别处：那里的文件变了也算', async () => {
    write('build/index.js', 'v1');
    write('build/helper.js', 'v1');
    manifest('a', 'zz-a');
    symlinkSync(join(root, 'build'), join(root, 'a', 'dist'));
    const sync = await baseline({ 'zz-a': true });
    write('build/helper.js', 'v2 longer');
    expect(await sync()).toEqual(['reload zz-a']);
  });

  it('整个目录没了：登记着的都卸下', async () => {
    built('a', 'zz-a');
    const sync = await baseline({ 'zz-a': true });
    rmSync(root, { recursive: true });
    expect(await sync()).toEqual(['unload zz-a']);
  });
});

// addDirectory 交回的句柄：目录是真的，加载器的 attach、热扫描与重新导入是替身，登记与卸下是真的 App
describe('接上的目录的句柄', () => {
  let root: string;
  const apps: App[] = [];
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-plugin-dirs-handle-')));
  });
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.stop().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });

  const write = (file: string, content: string): void => {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), content);
  };
  const built = (dir: string, name: string): void => {
    write(`${dir}/package.json`, JSON.stringify({ name, main: 'dist/index.js', keywords: ['aalis-plugin'] }));
    write(`${dir}/dist/index.js`, 'v1');
  };
  const instances = (app: App): string[] => app.plugins.getStatus().map(status => status.instanceId);
  /** 接目录的一方给的规则，这一组用例不看它说什么 */
  const SHARED = (): boolean => false;

  /** 接上 root。`held`：已登记、算作从这个目录导入的插件；`reload`：替身的重新导入 */
  async function attached(
    held: PluginDefinition[] = [],
    reload: (name: string) => Promise<boolean> = async () => true,
  ) {
    const errors: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn() {},
      error: (...args: unknown[]) => void errors.push(args.map(String).join(' ')),
      child: () => logger,
    };
    const app = new App({ logger });
    apps.push(app);
    for (const definition of held) await app.plugins.register(definition);
    const calls: string[] = [];
    const rules: unknown[] = [];
    const directory = attachPluginDirectory(
      {
        app,
        async rescan() {
          calls.push('rescan');
          return [];
        },
        reload(name) {
          calls.push(`reload ${name}`);
          return reload(name);
        },
      },
      {
        attach: (dir, shared) => {
          rules.push(shared);
          return {
            dir,
            holds: definition => held.includes(definition),
            supersedes: () => false,
            detach: () => void calls.push('detach'),
          };
        },
      },
      root,
      { shared: SHARED },
    );
    return { app, calls, errors, directory, rules };
  }

  it('接目录时给的规则原样交给加载器', async () => {
    const { rules } = await attached();
    expect(rules).toEqual([SHARED]);
  });

  it('第一遍把目录下现有的包都当新出现：没人登记的热扫描一次，登记着的这一份重新导入', async () => {
    built('a', 'zz-a');
    built('b', 'zz-b');
    built('c', 'zz-c');
    const { calls, directory } = await attached([definePlugin({ name: 'zz-c', apply() {} })]);
    expect(calls).toEqual([]);
    await directory.sync();
    expect([...calls].sort()).toEqual(['reload zz-c', 'rescan']);
    await directory.sync();
    expect(calls).toHaveLength(2);
  });

  it('登记着的这一份：构建产物变了重新导入，文件夹删了卸下它的各实例；别处来的同名插件不动', async () => {
    const definition = definePlugin({ name: 'zz-a', reusable: true, apply() {} });
    const { app, calls, directory } = await attached([definition]);
    await app.plugins.register(definition, {}, 'zz-a:second');
    await app.plugins.register(definePlugin({ name: 'zz-taken', apply() {} }));
    expect(instances(app)).toEqual(['zz-a', 'zz-a:second', 'zz-taken']);
    built('taken', 'zz-taken');
    built('a', 'zz-a');
    await directory.sync();
    expect(calls).toEqual(['reload zz-a']);
    write('a/dist/index.js', 'v2 longer');
    await directory.sync();
    expect(calls).toEqual(['reload zz-a', 'reload zz-a']);
    rmSync(join(root, 'a'), { recursive: true });
    rmSync(join(root, 'taken'), { recursive: true });
    await directory.sync();
    expect(instances(app)).toEqual(['zz-taken']);
    expect(calls).toEqual(['reload zz-a', 'reload zz-a']);
  });

  it('包不在了、卸它的途中又有它的实例登记上（如配置里新写了它的后缀实例段）：接着卸，兑现时一个不剩', async () => {
    const closed = deferred();
    const mine = definePlugin({
      name: 'zz-a',
      reusable: true,
      uses: { lifecycle },
      apply({ lifecycle }) {
        lifecycle.use.onDispose(() => closed.promise);
      },
    });
    const { app, directory } = await attached([mine]);
    built('a', 'zz-a');
    await directory.sync();
    rmSync(join(root, 'a'), { recursive: true });
    const syncing = directory.sync();
    await macrotask();
    expect(app.plugins.getPlugin('zz-a')?.state).toBe('deactivating');
    await app.plugins.register(mine, {}, 'zz-a:second');
    closed.resolve();
    await syncing;
    expect(instances(app)).toEqual([]);
  });

  it('一个包不在了只卸从这个目录装载的、这个名字的实例：同一个目录装载的别的插件、别处来的同名插件都不动', async () => {
    const { app, directory } = await attached([
      definePlugin({ name: 'zz-a', apply() {} }),
      definePlugin({ name: 'zz-b', apply() {} }),
    ]);
    await app.plugins.register(definePlugin({ name: 'zz-a', reusable: true, apply() {} }), {}, 'zz-a:elsewhere');
    built('a', 'zz-a');
    built('b', 'zz-b');
    await directory.sync();
    rmSync(join(root, 'a'), { recursive: true });
    await directory.sync();
    expect(instances(app)).toEqual(['zz-b', 'zz-a:elsewhere']);
  });

  it('一个动作失败只记下、不拒绝，之后照常对', async () => {
    let fail = true;
    const { calls, errors, directory } = await attached([definePlugin({ name: 'zz-a', apply() {} })], async () => {
      if (fail) throw new Error('导入不了');
      return true;
    });
    built('a', 'zz-a');
    await directory.sync();
    expect(errors).toEqual(['重新导入插件 "zz-a" 失败: Error: 导入不了']);
    fail = false;
    write('a/dist/index.js', 'v2 longer');
    await directory.sync();
    expect(calls).toEqual(['reload zz-a', 'reload zz-a']);
    expect(errors).toHaveLength(1);
  });

  it('各遍依次做：一遍没做完时再调的排在它后面，看到的是那时的目录', async () => {
    const gate = deferred<boolean>();
    const { calls, directory } = await attached([definePlugin({ name: 'zz-a', apply() {} })], () => gate.promise);
    built('a', 'zz-a');
    const first = directory.sync();
    await macrotask();
    expect(calls).toEqual(['reload zz-a']);
    const second = directory.sync();
    write('a/dist/index.js', 'v2 longer');
    await macrotask();
    expect(calls).toEqual(['reload zz-a']);
    gate.resolve(true);
    await Promise.all([first, second]);
    expect(calls).toEqual(['reload zz-a', 'reload zz-a']);
  });

  it('开始停机之后不再对', async () => {
    const gate = deferred();
    const slow = definePlugin({
      name: 'zz-slow',
      uses: { lifecycle },
      apply({ lifecycle }) {
        lifecycle.use.onDispose(() => gate.promise);
      },
    });
    const { app, calls, directory } = await attached();
    await app.plugins.register(slow);
    built('a', 'zz-a');
    const stopped = app.stop();
    try {
      await directory.sync();
      expect(calls).toEqual([]);
    } finally {
      gate.resolve();
    }
    await stopped;
  });

  it('remove 当即摘掉目录、卸下从它装载的各实例并等它们关完，再调一次的同样等，别处来的不动；之后再调 sync 不对', async () => {
    const closed = deferred();
    const mine = definePlugin({
      name: 'zz-a',
      reusable: true,
      uses: { lifecycle },
      apply({ lifecycle }) {
        lifecycle.use.onDispose(() => closed.promise);
      },
    });
    const { app, calls, directory } = await attached([mine]);
    await app.plugins.register(mine, {}, 'zz-a:second');
    await app.plugins.register(definePlugin({ name: 'zz-other', apply() {} }));
    let removed = 0;
    const removing = [directory.remove(), directory.remove()].map(done => done.then(() => void removed++));
    expect(calls).toEqual(['detach', 'detach']);
    await macrotask();
    // 在卸，还没关完
    expect(app.plugins.getPlugin('zz-a')?.state).toBe('deactivating');
    expect(removed).toBe(0);
    closed.resolve();
    await Promise.all(removing);
    expect(instances(app)).toEqual(['zz-other']);
    built('a', 'zz-a');
    await directory.sync();
    expect(calls).toEqual(['detach', 'detach']);
  });

  it('remove 时在途的那一遍正等着一个初始化还没返回的插件：把它卸下，那一遍随之落定', async () => {
    // 初始化等到本激活被拿下才返回
    const hung = definePlugin({
      name: 'zz-hung',
      uses: { lifecycle },
      apply: ({ lifecycle }) =>
        new Promise<void>(resolve => lifecycle.use.signal.addEventListener('abort', () => resolve())),
    });
    const { app } = await attached();
    const held: PluginDefinition[] = [hung];
    const stuck = attachPluginDirectory(
      {
        app,
        async rescan() {
          await app.plugins.register(hung);
          return [];
        },
        reload: async () => true,
      },
      {
        attach: dir => ({ dir, holds: definition => held.includes(definition), supersedes: () => false, detach() {} }),
      },
      root,
      { shared: SHARED },
    );
    built('a', 'zz-hung');
    const syncing = stuck.sync();
    await macrotask();
    expect(app.plugins.getPlugin('zz-hung')?.state).toBe('activating');
    await stuck.remove();
    await syncing;
    expect(instances(app)).toEqual([]);
  });

  // 那一遍里已经导入、还没登记的，由发现驱动在登记前问加载器、丢掉（见 plugin-discovery 的用例），这里不必等它
  it('remove 不等在途的那一遍：从这个目录装载的卸完就交回', async () => {
    const gate = deferred();
    const { app } = await attached();
    const directory = attachPluginDirectory(
      {
        app,
        // 那一遍卡着不落定（如同一批里一个不相干的插件初始化不返回）
        async rescan() {
          await gate.promise;
          return [];
        },
        reload: async () => true,
      },
      { attach: dir => ({ dir, holds: () => false, supersedes: () => false, detach() {} }) },
      root,
      { shared: SHARED },
    );
    built('a', 'zz-a');
    const syncing = directory.sync();
    await macrotask();
    let removed = false;
    void directory.remove().then(() => {
      removed = true;
    });
    await macrotask();
    expect(removed).toBe(true);
    gate.resolve();
    await syncing;
  });

  it('remove 卸的途中又有从这个目录导入的定义登记上实例（如热扫描从还在册的定义登记后缀实例）：接着卸，兑现时一个不剩', async () => {
    const closed = deferred();
    const mine = definePlugin({
      name: 'zz-a',
      reusable: true,
      uses: { lifecycle },
      apply({ lifecycle }) {
        lifecycle.use.onDispose(() => closed.promise);
      },
    });
    const { app, directory } = await attached([mine]);
    const removing = directory.remove();
    await macrotask();
    expect(app.plugins.getPlugin('zz-a')?.state).toBe('deactivating');
    await app.plugins.register(mine, {}, 'zz-a:second');
    closed.resolve();
    await removing;
    expect(instances(app)).toEqual([]);
  });

  it('remove 发起前一个实例的卸载时，它的取消监听把后面一个 id 卸掉、换成别处登记的：换上的那一个不卸', async () => {
    const held: PluginDefinition[] = [];
    const { app, directory } = await attached(held);
    const elsewhere = definePlugin({ name: 'zz-b', apply() {} });
    const started = deferred<void>();
    // 初始化还没返回时被卸：取消监听在发起卸载的那个调用栈里跑
    const first = definePlugin({
      name: 'zz-a',
      uses: { lifecycle },
      apply({ lifecycle }) {
        return new Promise<void>(resolve => {
          lifecycle.use.signal.addEventListener('abort', () => {
            void app.plugins.unload('zz-b');
            void app.plugins.register(elsewhere);
            resolve();
          });
          started.resolve();
        });
      },
    });
    // 停用着登记：没有激活，卸载当场离开注册表，同一个 id 随即能再登记
    const second = definePlugin({ name: 'zz-b', apply() {} });
    held.push(first, second);
    const registering = app.plugins.register(first);
    await started.promise;
    await app.plugins.register(second, {}, 'zz-b', { disabled: true });
    await directory.remove();
    await registering;
    expect(app.plugins.getPlugin('zz-b')?.definition).toBe(elsewhere);
    expect(instances(app)).toEqual(['zz-b']);
  });

  // 发现驱动问过加载器来源没撤掉、到登记之间没有间隙；在这一段里调的 remove（如配置同步的日志回调里）看不到将要登记的
  it('remove 在发现驱动过了来源检查、还没登记的那一段里调：随后登记上的也卸下', async () => {
    const mine = definePlugin({ name: 'zz-a', apply() {} });
    const { app } = await attached();
    let removing!: Promise<void>;
    const directory: PluginDirectory = attachPluginDirectory(
      {
        app,
        async rescan() {
          removing = directory.remove();
          await app.plugins.register(mine);
          return [];
        },
        reload: async () => true,
      },
      { attach: dir => ({ dir, holds: definition => definition === mine, supersedes: () => false, detach() {} }) },
      root,
      { shared: SHARED },
    );
    built('a', 'zz-a');
    await directory.sync();
    await removing;
    expect(instances(app)).toEqual([]);
  });

  it('开始停机之后调的 remove 摘掉目录、当场兑现，不去卸从这个目录装载的实例：它们由停机关掉', async () => {
    const gate = deferred();
    const mine = definePlugin({
      name: 'zz-a',
      uses: { lifecycle },
      apply({ lifecycle }) {
        lifecycle.use.onDispose(() => gate.promise);
      },
    });
    const { app, calls, directory } = await attached([mine]);
    const unload = vi.spyOn(app.plugins, 'unload');
    const stopped = app.stop();
    try {
      let removed = false;
      void directory.remove().then(() => {
        removed = true;
      });
      await macrotask();
      expect(removed).toBe(true);
      expect(calls).toEqual(['detach']);
      expect(unload).not.toHaveBeenCalled();
    } finally {
      gate.resolve();
    }
    await stopped;
  });

  it.each([
    ['remove 之后', (_app: App, directory: PluginDirectory) => directory.remove()],
    ['开始停机之后', (app: App) => app.stop()],
  ])('%s：再调的 sync 当场兑现，先前调的、排在卡住的那一遍后面的轮到时不对', async (_label, end) => {
    const gate = deferred();
    const { app } = await attached();
    let rescans = 0;
    const directory = attachPluginDirectory(
      {
        app,
        async rescan() {
          rescans++;
          await gate.promise;
          return [];
        },
        reload: async () => true,
      },
      { attach: dir => ({ dir, holds: () => false, supersedes: () => false, detach() {} }) },
      root,
      { shared: SHARED },
    );
    built('a', 'zz-a');
    const stuck = directory.sync();
    await macrotask();
    const queued = directory.sync();
    built('b', 'zz-b');
    await end(app, directory);
    let settled = false;
    void directory.sync().then(() => {
      settled = true;
    });
    await macrotask();
    expect(settled).toBe(true);
    gate.resolve();
    await Promise.all([stuck, queued]);
    expect(rescans).toBe(1);
  });
});

// 撤掉再接上、同名与没写 name 的包：目录、加载器、发现驱动与内核实例都是真的，装载在用例运行器里导入（解析钩子在这里不生效，
// 这几条用不到它）
describe('接上的目录：真实的加载器与发现驱动', () => {
  let root: string;
  let app: App;
  let loader: ReturnType<typeof withPluginDirectories>;
  let discovery: ReturnType<typeof createPluginDiscovery>;
  let warns: string[];
  let errors: string[];
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-plugin-dirs-real-')));
    warns = [];
    errors = [];
    const line = (args: unknown[]): string => args.map(String).join(' ');
    const logger: Logger = {
      debug() {},
      info() {},
      warn: (...args: unknown[]) => void warns.push(line(args)),
      error: (...args: unknown[]) => void errors.push(line(args)),
      child: () => logger,
    };
    app = new App({ logger });
    loader = withPluginDirectories({ discover: async () => [], load: async () => null }, root);
    discovery = createPluginDiscovery(app, loader, createConfigStore({}), NO_CONFIG_SYNC);
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await app.stop();
    // 停机之后的 remove 只摘掉目录：它登记的模块解析钩子是进程级的，不随 App 停掉
    await Promise.all(attached.splice(0).map(directory => directory.remove()));
    rmSync(root, { recursive: true, force: true });
  });

  const attached: PluginDirectory[] = [];
  /** 把 root 下的子目录 sub（缺省是 root 自己）接成一个来源，用例结束时摘掉 */
  const attach = (sub = ''): PluginDirectory => {
    const directory = attachPluginDirectory(
      { app, rescan: discovery.rescan, reload: discovery.reload },
      loader,
      join(root, sub),
      { shared: () => false },
    );
    attached.push(directory);
    return directory;
  };
  /** 在 root 下的 folder 里写一个插件包，入口在包根 */
  const plugin = (folder: string, manifest: Record<string, unknown>, source: string): void => {
    mkdirSync(join(root, folder), { recursive: true });
    writeFileSync(
      join(root, folder, 'package.json'),
      JSON.stringify({ type: 'module', main: 'index.js', keywords: ['aalis-plugin'], ...manifest }),
    );
    writeFileSync(join(root, folder, 'index.js'), source);
  };
  const bare = (name: string): string => `export default { name: ${JSON.stringify(name)}, apply() {} };\n`;

  it('撤掉之后再导入先前从它发现的包：不装载，包里的模块也不执行', async () => {
    const evaluated = vi.fn();
    vi.stubGlobal('zzEvaluated', evaluated);
    plugin('late', { name: 'zz-late' }, `globalThis.zzEvaluated();\n${bare('zz-late')}`);
    const directory = attach();
    const [desc] = await loader.discover(silentLogger());
    await directory.remove();
    await expect(loader.load(desc, silentLogger())).rejects.toThrow('已不是插件来源，不装载');
    expect(evaluated).not.toHaveBeenCalled();
  });

  it('导入到一半时撤掉、删掉这个包再接上同一个目录：那一次导入出来的定义不登记', async () => {
    let reached = false;
    const gate = deferred();
    vi.stubGlobal('zzPluginGate', () => {
      reached = true;
      return gate.promise;
    });
    plugin('gated', { name: 'zz-gated' }, `await globalThis.zzPluginGate();\n${bare('zz-gated')}`);
    const first = attach();
    const syncing = first.sync();
    await expect.poll(() => reached).toBe(true);
    await first.remove();
    rmSync(join(root, 'gated'), { recursive: true });
    attach();
    gate.resolve();
    await syncing;
    expect(app.plugins.getPlugin('zz-gated')).toBeUndefined();
  });

  /** 改写 gated 文件夹里那个插件包的包清单 */
  const rewrite = (manifest: Record<string, unknown>): void =>
    writeFileSync(
      join(root, 'gated', 'package.json'),
      JSON.stringify({ type: 'module', main: 'index.js', ...manifest }),
    );
  // 那一遍对的时候包还没登记，无从卸下。导入落定之后，发现驱动登记前问加载器来源撤掉了没有。文件夹不再是真实目录、包清单读不出、
  // 不再声明是插件、不再是这个名字（与对一遍时卸下的判据相同），或入口文件不在了，都算撤掉
  it.each([
    ['它的文件夹删了', () => rmSync(join(root, 'gated'), { recursive: true })],
    [
      '它的文件夹换成了指向原目录的符号链接',
      () => {
        const folder = join(root, 'gated');
        const moved = join(mkdtempSync(join(root, 'moved-')), 'gated');
        renameSync(folder, moved);
        symlinkSync(moved, folder);
      },
    ],
    ['包清单删了 aalis-plugin 关键词', () => rewrite({ name: 'zz-gated' })],
    ['包清单改了名字', () => rewrite({ name: 'zz-renamed', keywords: ['aalis-plugin'] })],
    ['入口文件删了', () => rmSync(join(root, 'gated', 'index.js'))],
  ])('别处的热扫描正导入一个包时%s、目录对过一遍：导入落定之后不登记', async (_label, change) => {
    let reached = false;
    const gate = deferred();
    // 只拦头一次导入：改了名字的，对一遍时按新名字热扫描，再导入一次这个包
    vi.stubGlobal('zzPluginGate', () => {
      if (reached) return;
      reached = true;
      return gate.promise;
    });
    plugin('gated', { name: 'zz-gated' }, `await globalThis.zzPluginGate();\n${bare('zz-gated')}`);
    const directory = attach();
    const scanning = discovery.rescan();
    await expect.poll(() => reached).toBe(true);
    change();
    await directory.sync();
    gate.resolve();
    await scanning;
    expect(app.plugins.getPlugin('zz-gated')).toBeUndefined();
  });

  it('撤掉再接上同一个目录，两次导入交出同一份定义：先前的导入晚落定，后接的句柄仍能卸下插件', async () => {
    const started = deferred();
    const gate = deferred();
    vi.stubGlobal('zzPluginGate', () => {
      started.resolve();
      return gate.promise;
    });
    vi.stubGlobal('zzSharedDefinition', { name: 'zz-gated', apply() {} });
    const source = 'export default globalThis.zzSharedDefinition;';
    plugin('gated', { name: 'zz-gated' }, `await globalThis.zzPluginGate();\n${source}`);
    const first = attach();
    const syncing = first.sync();
    await started.promise;
    await first.remove();
    rewrite({ name: 'zz-gated', main: 'new.js', keywords: ['aalis-plugin'] });
    writeFileSync(join(root, 'gated', 'new.js'), source);
    const second = attach();
    await second.sync();
    expect(app.plugins.getPlugin('zz-gated')?.state).toBe('active');
    gate.resolve();
    await syncing;
    await second.remove();
    expect(app.plugins.getPlugin('zz-gated')).toBeUndefined();
  });

  it('导入途中另一个接着的目录换成了普通文件：它的包不登记，同一批里别的目录的包照常登记', async () => {
    const started = deferred();
    const gate = deferred();
    vi.stubGlobal('zzPluginGate', () => {
      started.resolve();
      return gate.promise;
    });
    plugin('a/good', { name: 'zz-good' }, bare('zz-good'));
    plugin('b/moving', { name: 'zz-moving' }, `await globalThis.zzPluginGate();\n${bare('zz-moving')}`);
    attach('a');
    attach('b');
    const scanning = discovery.rescan();
    await started.promise;
    renameSync(join(root, 'b'), join(root, 'old'));
    writeFileSync(join(root, 'b'), '');
    gate.resolve();
    await scanning;
    expect(app.plugins.getStatus().map(status => [status.name, status.state])).toEqual([['zz-good', 'active']]);
  });

  it('另一个目录里名字不符而被拒载的包交出同一份定义：那份定义记着的来源不变，撤掉原来的目录照样卸下它', async () => {
    vi.stubGlobal('zzSharedDefinition', { name: 'zz-first', apply() {} });
    const source = 'export default globalThis.zzSharedDefinition;';
    plugin('a/first', { name: 'zz-first' }, source);
    const first = attach('a');
    await first.sync();
    expect(app.plugins.getPlugin('zz-first')?.state).toBe('active');
    plugin('b/second', { name: 'zz-second' }, source);
    await attach('b').sync();
    expect(discovery.loadFailure('zz-second')).toBeDefined();
    await first.remove();
    expect(app.plugins.getPlugin('zz-first')).toBeUndefined();
  });

  it('撤掉之后再调旧句柄的 remove：后来接上的那一次与它装的插件不受影响', async () => {
    plugin('a', { name: 'zz-a' }, bare('zz-a'));
    const first = attach();
    await first.remove();
    const second = attach();
    await second.sync();
    expect(app.plugins.getPlugin('zz-a')?.state).toBe('active');
    await first.remove();
    expect(app.plugins.getPlugin('zz-a')?.state).toBe('active');
    // 后来接上的那一次照常管着这个目录：新放进的包装载，删掉的包卸下
    plugin('b', { name: 'zz-b' }, bare('zz-b'));
    rmSync(join(root, 'a'), { recursive: true });
    await second.sync();
    expect(app.plugins.getStatus().map(status => [status.instanceId, status.state])).toEqual([['zz-b', 'active']]);
  });

  it('撤掉时还排着的一遍：不动后来接上的那一次装载的', async () => {
    const [scanning, gate] = [deferred(), deferred()];
    let scans = 0;
    loader = withPluginDirectories(
      {
        async discover() {
          if (scans++ > 0) return [];
          scanning.resolve();
          await gate.promise;
          return [];
        },
        load: async () => null,
      },
      root,
    );
    discovery = createPluginDiscovery(app, loader, createConfigStore({}), NO_CONFIG_SYNC);
    plugin('a', { name: 'zz-a' }, bare('zz-a'));
    const first = attach();
    const older = [first.sync(), first.sync()];
    await scanning.promise;
    await first.remove();
    await attach().sync();
    const entry = app.plugins.getPlugin('zz-a');
    expect(entry?.state).toBe('active');
    gate.resolve();
    await Promise.all(older);
    expect(app.plugins.getPlugin('zz-a')?.definition).toBe(entry?.definition);
  });

  it('撤掉、卸完之后，导入过的定义还在也不留着接目录时交来的规则', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    plugin('a', { name: 'zz-a' }, bare('zz-a'));
    let definition: PluginDefinition | undefined;
    const used = async (): Promise<WeakRef<object>> => {
      const shared = () => false;
      const directory = attachPluginDirectory(
        { app, rescan: discovery.rescan, reload: discovery.reload },
        loader,
        root,
        { shared },
      );
      await directory.sync();
      definition = app.plugins.getPlugin('zz-a')?.definition;
      await directory.remove();
      return new WeakRef(shared);
    };
    const shared = await used();
    await macrotask();
    gc();
    expect(definition?.name).toBe('zz-a');
    expect(shared.deref()).toBeUndefined();
  });

  /** 名为 zz-a 的插件包，关闭时等全局的 zzCloseGate */
  const slowToClose = (folder: string): void =>
    plugin(
      folder,
      { name: 'zz-a' },
      `import { definePlugin, lifecycle } from ${JSON.stringify(join(repoRoot, 'packages/core/src/index.ts'))};
export default definePlugin({
  name: 'zz-a',
  uses: { lifecycle },
  apply: ({ lifecycle }) => void lifecycle.use.onDispose(() => globalThis.zzCloseGate()),
});\n`,
    );

  it('上一次接上的还没卸完时又接上同一个目录：第一遍等它们都卸完再对，中间又接上、撤掉过一次的也等，每次再接都是这样', async () => {
    let closed = deferred();
    vi.stubGlobal('zzCloseGate', () => closed.promise);
    slowToClose('a');
    let directory = attach();
    await directory.sync();
    for (const _ of [1, 2]) {
      closed = deferred();
      const old = app.plugins.getPlugin('zz-a')?.definition;
      const removing = directory.remove();
      await attach().remove();
      directory = attach();
      const syncing = directory.sync();
      await macrotask();
      expect(app.plugins.getPlugin('zz-a')?.state).toBe('deactivating');
      closed.resolve();
      await Promise.all([removing, syncing]);
      const now = app.plugins.getPlugin('zz-a');
      expect([now?.state, now?.definition !== old]).toEqual(['active', true]);
      // 再对一遍，自己装的不当成先前那一次的
      await directory.sync();
      expect(app.plugins.getPlugin('zz-a')?.definition).toBe(now?.definition);
    }
  });

  it('撤目录时，初始化途中被叫停的插件在取消信号的监听里就接上同一个目录：第一遍照样等旧的卸完再装载', async () => {
    const [started, initialized] = [deferred(), deferred()];
    let syncing: Promise<void> | undefined;
    vi.stubGlobal('zzStarted', () => {
      started.resolve();
      return initialized.promise;
    });
    vi.stubGlobal('zzAborted', () => {
      syncing ??= attach().sync();
    });
    plugin(
      'a',
      { name: 'zz-a' },
      `import { definePlugin, lifecycle } from ${JSON.stringify(join(repoRoot, 'packages/core/src/index.ts'))};
export default definePlugin({
  name: 'zz-a',
  uses: { lifecycle },
  apply({ lifecycle }) {
    lifecycle.use.signal.addEventListener('abort', () => globalThis.zzAborted?.());
    return globalThis.zzStarted();
  },
});\n`,
    );
    const first = attach();
    const initial = first.sync();
    await started.promise;
    const old = app.plugins.getPlugin('zz-a')?.definition;
    const removing = first.remove();
    expect(syncing).toBeDefined();
    initialized.resolve();
    await Promise.all([initial, removing, syncing]);
    const now = app.plugins.getPlugin('zz-a');
    expect([now?.state, now?.definition !== old]).toEqual(['active', true]);
  });

  it('从一个目录装载的还没卸完，不挡住接别的目录的第一遍', async () => {
    const closed = deferred();
    vi.stubGlobal('zzCloseGate', () => closed.promise);
    slowToClose('one/a');
    plugin('two/b', { name: 'zz-b' }, bare('zz-b'));
    const one = attach('one');
    await one.sync();
    const removing = one.remove();
    await attach('two').sync();
    expect(app.plugins.getStatus().map(status => [status.instanceId, status.state])).toEqual([
      ['zz-a', 'deactivating'],
      ['zz-b', 'active'],
    ]);
    closed.resolve();
    await removing;
  });

  it('旧的一遍扫描途中目录撤掉、又接上并开始了新的一遍：旧的那一遍轮到撤掉的包时不作废新的导入', async () => {
    const [scanning, slow, importing, gate] = [deferred(), deferred(), deferred(), deferred()];
    vi.stubGlobal('zzPluginGate', () => {
      importing.resolve();
      return gate.promise;
    });
    let hosted: PluginDescriptor[] = [{ name: 'zz-slow', source: 'hosted' }];
    loader = withPluginDirectories(
      {
        discover: async () => hosted,
        async load() {
          scanning.resolve();
          await slow.promise;
          return null;
        },
      },
      root,
    );
    discovery = createPluginDiscovery(app, loader, createConfigStore({}), NO_CONFIG_SYNC);
    plugin('gated', { name: 'zz-gated' }, `await globalThis.zzPluginGate();\n${bare('zz-gated')}`);
    const first = attach();
    const older = first.sync();
    await scanning.promise;
    await first.remove();
    hosted = [];
    const newer = attach().sync();
    await importing.promise;
    slow.resolve();
    await older;
    gate.resolve();
    await newer;
    expect(app.plugins.getPlugin('zz-gated')?.state).toBe('active');
    expect(discovery.loadFailure('zz-gated')).toBeUndefined();
  });

  // 对一遍时看的是排在前面的那一份，它算不出指纹就不热扫描；这里由别处的一次热扫描触发发现
  it('几个文件夹的包同名：读目录时排在前面的那一份占住名字，它入口解不出时后面的也不装，每个后面的记一条 warn 点名它与占住名字的那一个', async () => {
    for (const folder of ['dup-one', 'dup-two', 'dup-three']) mkdirSync(join(root, folder));
    const [first, ...later] = readdirSync(root) as [string, string, string];
    // 排在前面的那份没构建：入口文件不在
    writeFileSync(
      join(root, first, 'package.json'),
      JSON.stringify({ name: 'zz-dup', type: 'module', main: 'index.js', keywords: ['aalis-plugin'] }),
    );
    for (const folder of later) plugin(folder, { name: 'zz-dup' }, bare('zz-dup'));
    attach();
    await discovery.rescan();
    expect(app.plugins.getPlugin('zz-dup')).toBeUndefined();
    for (const folder of later) {
      expect(warns.filter(w => w.includes(folder))).toEqual([expect.stringContaining(first)]);
    }
  });

  it('只多出一个包清单没写 name 的插件包：对一遍时发现记下拒载原因，没变的不再记', async () => {
    const directory = attach();
    await directory.sync();
    plugin('nameless', {}, bare('nameless'));
    await directory.sync();
    await directory.sync();
    expect(errors.filter(e => e.includes('"nameless"') && e.includes('没有写 name'))).toHaveLength(1);
  });
});

// 插件经 plugin-source 接的目录：加载器是替身，业务层、登记与关闭是真的
describe('插件接的目录：目录里的插件与接它的那个之间', () => {
  /** zz-owner 接目录，另声明需要 `uses`；`mine` 是从那个目录装载的 */
  function owned(mine: PluginDefinition, uses: PluginDefinition['uses'] = {}) {
    const app = new App({ logger: silentLogger() });
    let live = false;
    const loader = {
      attach(dir: string) {
        live = true;
        return {
          dir,
          holds: (definition: PluginDefinition) => definition === mine,
          supersedes: () => false,
          detach() {
            live = false;
          },
        };
      },
    };
    const driver = { app, rescan: async () => [], reload: async () => false };
    const source: Partial<PluginSourceService> = {
      addDirectory: (dir, options) => attachPluginDirectory(driver, loader, dir, options),
    };
    const root = app.bind({ provide }).provide.use;
    root(pluginSource, source as PluginSourceService, { exclusive: true });
    const definition = definePlugin({
      name: 'zz-owner',
      uses: { source: pluginSource, ...uses },
      apply: ({ source }) => void source.use.addDirectory?.(tmpdir(), { shared: () => true }),
    });
    return { app, root, definition, attached: () => live };
  }

  it('目录里的插件提供接目录的那个必需的服务：后者照常关完，前者随之卸下', async () => {
    const needed = defineService<object>('zz-needed');
    const mine = definePlugin({
      name: 'zz-mine',
      uses: { provide },
      apply: ({ provide }) => void provide.use(needed, {}),
    });
    const { app, root, definition, attached } = owned(mine, { needed });
    root(needed, {});
    await app.plugins.register(definition);
    await app.plugins.register(mine);
    expect(attached()).toBe(true);
    void app.plugins.disable('zz-owner');
    await macrotask();
    expect(attached()).toBe(false);
    expect(app.plugins.getStatus().map(({ instanceId, state }) => [instanceId, state])).toEqual([
      ['zz-owner', 'disabled'],
    ]);
    await app.stop();
  });

  it('接目录的那个换上自己目录里的定义：随目录一起卸下，换代码有结果', async () => {
    const mine = definePlugin({ name: 'zz-owner', apply() {} });
    const { app, definition } = owned(mine);
    await app.plugins.register(definition);
    let result: unknown;
    void Promise.resolve(app.plugins.reload('zz-owner', { definition: mine })).then(done => {
      result = done;
    });
    await macrotask();
    expect([result, app.plugins.getStatus()]).toEqual([true, []]);
    await app.stop();
  });
});
