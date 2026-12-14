import { execFileSync } from 'node:child_process';
import fs, { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pluginDefinitionOf } from '../../packages/api-plugin-source/src/index.js';
import { createConfigStore } from '../../packages/core/src/config-store.js';
import { App, type Logger } from '../../packages/core/src/index.js';
import { createPluginDiscovery, type PluginDescriptor } from '../../packages/core/src/plugin-discovery.js';
import { installConsoleSink } from '../../packages/runtime/src/console-sink.js';
import { createFsPluginLoader } from '../../packages/runtime/src/fs-loader.js';
import { logHub } from '../../packages/runtime/src/log-hub.js';
import { createNodeModulesPluginLoader, loadPluginDefinition } from '../../packages/runtime/src/node-modules-loader.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { silentLogger } from '../helpers/silent-logger.js';

const repoRoot = join(import.meta.dirname, '..', '..');
const hub = new LogHub();
const loaderLogger = new DefaultLogger('aalis:loader', 'info', hub);

// ════════════════════════════════════════════════════════════
// 加载链信号：「装了没反应」死门族的告警锚。
// 入口只认 default 导出的插件定义（definePlugin 的产物）；不是就
// 必须出声。pluginDefinitionOf 是两加载器共用的解包点。
// ════════════════════════════════════════════════════════════

function writePkg(nm: string, name: string, pkg: Record<string, unknown>, entrySource?: string): void {
  const dir = join(nm, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...pkg }));
  if (entrySource !== undefined) writeFileSync(join(dir, 'index.mjs'), entrySource);
}

function capturingLogger() {
  const warns: string[] = [];
  const errors: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn(message: string) {
      warns.push(message);
    },
    error(message: string) {
      errors.push(message);
    },
    child() {
      return logger;
    },
  };
  return { logger, warns, errors };
}

describe('加载链信号', () => {
  let proj: string;
  let warns: string[];
  let offHub: () => void;

  beforeEach(() => {
    proj = mkdtempSync(join(tmpdir(), 'aalis-loader-'));
    const nm = join(proj, 'node_modules');
    writeFileSync(
      join(proj, 'package.json'),
      JSON.stringify({
        name: 'proj',
        dependencies: {
          'plugin-default': '1.0.0',
          'plugin-mismatch': '1.0.0',
          'plugin-named': '1.0.0',
          libish: '1.0.0',
          broken: '1.0.0',
        },
      }),
    );
    writePkg(
      nm,
      'plugin-default',
      { main: 'index.mjs', keywords: ['aalis-plugin'] },
      'function definePlugin(d) { return d; }\nexport default definePlugin({ name: "plugin-default", apply() {} });\n',
    );
    writePkg(
      nm,
      'plugin-mismatch',
      { main: 'index.mjs', keywords: ['aalis-plugin'] },
      'function definePlugin(d) { return d; }\nexport default definePlugin({ name: "other-name", apply() {} });\n',
    );
    writePkg(
      nm,
      'plugin-named',
      { main: 'index.mjs', keywords: ['aalis-plugin'] },
      'export const name = "plugin-named";\nexport function apply() {}\n',
    );
    writePkg(nm, 'libish', { main: 'index.mjs', peerDependencies: { '@aalis/core': '*' } }, 'export const x = 1;\n');
    writePkg(nm, 'broken', { main: 'missing.mjs', keywords: ['aalis-plugin'] });
    warns = [];
    offHub = hub.onEntry(e => {
      if (e.level === 'warn' && e.scope === 'aalis:loader') warns.push(e.message);
    });
  });

  afterEach(() => {
    offHub();
    rmSync(proj, { recursive: true, force: true });
  });

  it('discover：入口解析失败与疑似缺关键词各自 warn 点名，正常插件照常收录', async () => {
    const loader = createNodeModulesPluginLoader(proj);
    const found = await loader.discover(loaderLogger);
    expect(found.map(d => d.name).sort()).toEqual(['plugin-default', 'plugin-mismatch', 'plugin-named']);
    expect(warns.some(w => w.includes('broken') && w.includes('入口无法解析'))).toBe(true);
    expect(warns.some(w => w.includes('libish') && w.includes('缺 "aalis-plugin"'))).toBe(true);
  });

  it('discover：告警称呼的是依赖名，带 scope 的依赖也是全名', async () => {
    writeFileSync(
      join(proj, 'package.json'),
      JSON.stringify({ name: 'proj', dependencies: { '@zz/broken': '1.0.0' } }),
    );
    writePkg(join(proj, 'node_modules'), '@zz/broken', { main: 'missing.mjs', keywords: ['aalis-plugin'] });
    await createNodeModulesPluginLoader(proj).discover(loaderLogger);
    expect(warns.filter(w => w.includes('入口无法解析'))).toEqual([expect.stringContaining('"@zz/broken"')]);
  });

  it('discover：optionalDependencies 里的插件也收', async () => {
    writeFileSync(
      join(proj, 'package.json'),
      JSON.stringify({ name: 'proj', optionalDependencies: { 'plugin-default': '1.0.0' } }),
    );
    const found = await createNodeModulesPluginLoader(proj).discover(loaderLogger);
    expect(found.map(d => d.name)).toEqual(['plugin-default']);
  });

  it('discover：依赖名与包清单的 name 不同（按别名安装）时，取包清单的 name', async () => {
    writeFileSync(
      join(proj, 'package.json'),
      JSON.stringify({ name: 'proj', dependencies: { 'plugin-alias': 'npm:plugin-real@1.0.0' } }),
    );
    writePkg(
      join(proj, 'node_modules'),
      'plugin-alias',
      { name: 'plugin-real', main: 'index.mjs', keywords: ['aalis-plugin'] },
      '',
    );
    const found = await createNodeModulesPluginLoader(proj).discover(loaderLogger);
    expect(found.map(d => d.name)).toEqual(['plugin-real']);
  });

  it('discover：包清单里 name 不是字符串的，与没写 name 一样按依赖名收录', async () => {
    writeFileSync(
      join(proj, 'package.json'),
      JSON.stringify({ name: 'proj', dependencies: { 'plugin-numeric': '1.0.0' } }),
    );
    writePkg(
      join(proj, 'node_modules'),
      'plugin-numeric',
      { name: 7, main: 'index.mjs', keywords: ['aalis-plugin'] },
      '',
    );
    const found = await createNodeModulesPluginLoader(proj).discover(loaderLogger);
    expect(found.map(d => d.name)).toEqual(['plugin-numeric']);
  });

  it('load：default definePlugin 可加载，无形状告警', async () => {
    const loader = createNodeModulesPluginLoader(proj);
    const desc = (await loader.discover(loaderLogger)).find(d => d.name === 'plugin-default');
    const def = await loader.load?.(desc as never, loaderLogger);
    expect(def?.name).toBe('plugin-default');
    expect(typeof def?.apply).toBe('function');
    expect(warns.filter(w => w.includes('plugin-default'))).toEqual([]);
  });

  it('pluginDefinitionOf：仅具名导出、无 default → warn 出声并跳过', async () => {
    expect(pluginDefinitionOf({ name: 'plugin-named', apply() {} })).toBeNull();
    const { logger, warns: local } = capturingLogger();
    expect(loadPluginDefinition({ name: 'plugin-named', apply() {} }, 'plugin-named', logger)).toBeNull();
    expect(local.some(w => w.includes('plugin-named') && w.includes('没有默认导出插件定义'))).toBe(true);

    const loader = createNodeModulesPluginLoader(proj);
    const desc = (await loader.discover(loaderLogger)).find(d => d.name === 'plugin-named');
    const def = await loader.load?.(desc as never, loaderLogger);
    expect(def).toBeNull();
    expect(warns.some(w => w.includes('plugin-named') && w.includes('没有默认导出插件定义'))).toBe(true);
  });

  it('pluginDefinitionOf：default 是函数或非定义对象 → warn 出声并跳过', async () => {
    const { logger, warns: local } = capturingLogger();
    function fnPlugin() {}
    expect(pluginDefinitionOf({ default: fnPlugin })).toBeNull();
    expect(loadPluginDefinition({ default: fnPlugin }, 'plugin-fn', logger)).toBeNull();
    class ClsPlugin {}
    expect(pluginDefinitionOf({ default: ClsPlugin })).toBeNull();
    expect(loadPluginDefinition({ default: ClsPlugin }, 'plugin-cls', logger)).toBeNull();
    expect(pluginDefinitionOf({ default: { foo: 1 } })).toBeNull();
    expect(loadPluginDefinition({ default: { foo: 1 } }, 'plugin-plain', logger)).toBeNull();
    expect(local.some(w => w.includes('plugin-fn') && w.includes('没有默认导出插件定义'))).toBe(true);
    expect(local.some(w => w.includes('plugin-cls') && w.includes('没有默认导出插件定义'))).toBe(true);
    expect(local.some(w => w.includes('plugin-plain') && w.includes('没有默认导出插件定义'))).toBe(true);

    // 端到端：export default function 的包必须发「没有默认导出插件定义」告警（而非假激活）
    writePkg(
      join(proj, 'node_modules'),
      'plugin-fn',
      { main: 'index.mjs', keywords: ['aalis-plugin'] },
      'export default function pluginFn() {}\n',
    );
    writeFileSync(join(proj, 'package.json'), JSON.stringify({ name: 'proj', dependencies: { 'plugin-fn': '1.0.0' } }));
    const loader = createNodeModulesPluginLoader(proj);
    const desc = (await loader.discover(loaderLogger)).find(d => d.name === 'plugin-fn');
    const def = await loader.load?.(desc as never, loaderLogger);
    expect(def).toBeNull();
    expect(warns.some(w => w.includes('plugin-fn') && w.includes('没有默认导出插件定义'))).toBe(true);
  });

  it('仓库自托管入口（安装集是仓库根，扫 packages/）：本仓的包都不触发疑似缺关键词告警', async () => {
    const { logger, warns: local } = capturingLogger();
    await createFsPluginLoader(join(repoRoot, 'packages')).discover(logger);
    expect(local.filter(w => w.includes('缺 "aalis-plugin"'))).toEqual([]);
  });
});

// 入口与宿主 import() 包名解析到的是同一个文件：exports 取 "." 的 import 条件目标，没有 exports 按 legacy main 规则。
// 以 Node 自己对包名的解析（在项目根执行 import.meta.resolve）作对照，不手写期望路径。
describe('插件入口按 import 条件解析', () => {
  let proj: string;
  let warns: string[];
  let offHub: () => void;
  const entry = (name: string) => `export default { name: ${JSON.stringify(name)}, apply() {} };\n`;
  /** 本进程启动参数里给的解析条件（测试框架给工作进程加的 --conditions）里，Node 内置条件之外的第一个 */
  const launchCondition = process.execArgv.find(
    (arg, i, all) => (all[i - 1] === '--conditions' || all[i - 1] === '-C') && arg !== 'node',
  );
  /** [包名, package.json 字段, 包内文件] */
  const shapes: Array<[string, Record<string, unknown>, string[]]> = [
    ['plugin-import-only', { exports: { '.': { import: './esm.mjs' } } }, ['esm.mjs']],
    ['plugin-dual', { exports: { '.': { require: './cjs.cjs', import: './esm.mjs' } } }, ['cjs.cjs', 'esm.mjs']],
    // exports 没开放 ./package.json：包目录按 node_modules 布局定位，元数据照读
    ['plugin-exports-string', { exports: './entry.mjs' }, ['entry.mjs']],
    ['plugin-conditions-sugar', { exports: { import: './esm.mjs', default: './cjs.cjs' } }, ['cjs.cjs', 'esm.mjs']],
    ['plugin-array-fallback', { exports: { '.': [{ worker: './w.mjs' }, './esm.mjs'] } }, ['w.mjs', 'esm.mjs']],
    ['plugin-module-sync', { exports: { 'module-sync': './sync.mjs', import: './esm.mjs' } }, ['sync.mjs', 'esm.mjs']],
    // 启动参数给的条件算在内：带着同一个条件的 Node 取这一支，不带的取 import 那一支
    [
      'plugin-launch-condition',
      { exports: { [String(launchCondition)]: './launch.mjs', import: './esm.mjs' } },
      ['launch.mjs', 'esm.mjs'],
    ],
    [
      'plugin-default-only',
      { type: 'module', exports: { '.': { types: './index.d.ts', default: './dist/index.js' } } },
      ['dist/index.js'],
    ],
    ['plugin-main-noext', { type: 'module', main: 'dist/index' }, ['dist/index.js']],
    ['plugin-main-dir', { type: 'module', main: 'lib' }, ['lib/index.js']],
    ['plugin-index-fallback', { type: 'module' }, ['index.js']],
    // 目标是相对包目录的地址：%20 是空格
    ['plugin-encoded-target', { exports: './entry%20file.mjs' }, ['entry file.mjs']],
    // 条件的值是数组、各项都没有匹配的条件：这个条件算没有匹配，接着看下一个
    [
      'plugin-condition-array-unmatched',
      { exports: { import: [{ worker: './w.mjs' }], default: './esm.mjs' } },
      ['w.mjs', 'esm.mjs'],
    ],
    // 回退数组里落到包目录之外的一项是无效目标，跳过它看下一项
    ['plugin-array-escape-fallback', { exports: ['./../plugin-dual/esm.mjs', './esm.mjs'] }, ['esm.mjs']],
    // 地址解析时去掉制表符，去掉之后才成了 .. 路径段：查路径段时看不出，解析出来落到包目录之外，同样是无效目标
    ['plugin-array-escape-hidden', { exports: ['./..\t/plugin-dual/esm.mjs', './esm.mjs'] }, ['esm.mjs']],
    // 开头的 ./ 之后有 .、..、node_modules 路径段的是无效目标，解析出来落在包目录里也一样：大小写不敏感，百分号写法与
    // 反斜杠分隔也算
    ['plugin-segment-dot', { exports: ['./dist/./wrong.mjs', './esm.mjs'] }, ['dist/wrong.mjs', 'esm.mjs']],
    ['plugin-segment-dotdot', { exports: ['./dist/../wrong.mjs', './esm.mjs'] }, ['wrong.mjs', 'esm.mjs']],
    ['plugin-segment-encoded', { exports: ['./dist/%2E%2e/wrong.mjs', './esm.mjs'] }, ['wrong.mjs', 'esm.mjs']],
    ['plugin-segment-backslash', { exports: ['./dist\\..\\wrong.mjs', './esm.mjs'] }, ['wrong.mjs', 'esm.mjs']],
    [
      'plugin-segment-node-modules',
      { exports: ['./Node_Modules/dep/wrong.mjs', './esm.mjs'] },
      ['node_modules/dep/wrong.mjs', 'esm.mjs'],
    ],
    [
      'plugin-segment-node-modules-encoded',
      { exports: ['./%6Eode_modules/dep/wrong.mjs', './esm.mjs'] },
      ['node_modules/dep/wrong.mjs', 'esm.mjs'],
    ],
    // 数字键只在解析走到的条件对象里才使包配置无效：没走到的分支里有不算
    [
      'plugin-numeric-key-unreached',
      { exports: { require: { '0': './cjs.cjs' }, import: './esm.mjs' } },
      ['cjs.cjs', 'esm.mjs'],
    ],
    // 像数字、但转成数再转回字符串不是它本身（01）、是负数或不小于 2^32−1 的键，只是不匹配的条件
    [
      'plugin-numeric-like-keys',
      { exports: { '01': './cjs.cjs', '-1': './cjs.cjs', '4294967295': './cjs.cjs', import: './esm.mjs' } },
      ['cjs.cjs', 'esm.mjs'],
    ],
  ];
  /** 入口解不出的写法：[包名, package.json 字段]，包内都有 index.mjs */
  const unresolvable: Array<[string, Record<string, unknown>]> = [
    ['plugin-no-dot', { exports: { './sub': './index.mjs' } }],
    ['plugin-require-only', { exports: { '.': { require: './index.mjs' } } }],
    ['plugin-target-missing', { exports: './missing.mjs' }],
    ['plugin-target-bare', { exports: { '.': 'index.mjs' } }],
    // 命中的条件值是 null、空数组或只含 null 的数组：到此为止，不再看后面的条件
    ['plugin-condition-null', { exports: { import: null, default: './index.mjs' } }],
    ['plugin-condition-empty-array', { exports: { import: [], default: './index.mjs' } }],
    ['plugin-condition-array-null', { exports: { import: [null], default: './index.mjs' } }],
    // 命中的条件值无效（不以 ./ 开头的字符串、数字）：同样到此为止
    ['plugin-condition-invalid', { exports: { import: 'index.mjs', default: './index.mjs' } }],
    ['plugin-condition-number', { exports: { import: 5, default: './index.mjs' } }],
    // 目标落到包目录之外：这里指向旁边一个包里真有的文件
    ['plugin-target-escapes', { exports: './../plugin-dual/esm.mjs' }],
    // 同一层既有以 . 打头的键又有不以 . 打头的：无效的包配置
    ['plugin-mixed-keys', { exports: { '.': './index.mjs', default: './index.mjs' } }],
    // 解析走到的条件对象里有数字键（转成数再转回字符串还是它本身、不小于 0、小于 2^32−1，小数也算）：无效的包配置，
    // 整次解析失败，数组的回退也不越过它
    ['plugin-numeric-key', { exports: { '0': './index.mjs', default: './index.mjs' } }],
    ['plugin-numeric-key-fraction', { exports: { import: { '1.5': './index.mjs', default: './index.mjs' } } }],
    ['plugin-numeric-key-in-array', { exports: [{ '0': './index.mjs' }, './index.mjs'] }],
  ];

  beforeEach(() => {
    proj = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-loader-entry-')));
    const nm = join(proj, 'node_modules');
    const deps: Record<string, string> = {};
    for (const [name, fields, files] of shapes) {
      writePkg(nm, name, { keywords: ['aalis-plugin'], ...fields });
      for (const file of files) {
        mkdirSync(dirname(join(nm, name, file)), { recursive: true });
        writeFileSync(join(nm, name, file), file.endsWith('.cjs') ? 'module.exports = {};\n' : entry(name));
      }
      deps[name] = '1.0.0';
    }
    for (const [name, fields] of unresolvable) {
      writePkg(nm, name, { keywords: ['aalis-plugin'], ...fields }, entry(name));
      deps[name] = '1.0.0';
    }
    // 不是插件的包：入口解得出，两个加载器都不收
    writePkg(nm, 'lib-not-plugin', { keywords: ['aalis-util'], main: 'index.mjs' }, 'export const x = 1;\n');
    deps['lib-not-plugin'] = '1.0.0';
    writeFileSync(join(proj, 'package.json'), JSON.stringify({ name: 'proj', dependencies: deps }));
    warns = [];
    offHub = hub.onEntry(e => {
      if (e.level === 'warn' && e.scope === 'aalis:loader') warns.push(e.message);
    });
  });

  afterEach(() => {
    offHub();
    rmSync(proj, { recursive: true, force: true });
  });

  it('各种 exports / main 写法：入口与 Node 对包名 import 解析到的是同一个文件，且能加载', async () => {
    const loader = createNodeModulesPluginLoader(proj);
    const found = await loader.discover(loaderLogger);
    const names = shapes.map(([name]) => name);
    const script = `for (const n of ${JSON.stringify(names)}) console.log(import.meta.resolve(n))`;
    // 作对照的 Node 带上本进程启动参数里的那个条件：没有它的话「启动参数给的条件算在内」守不住
    expect(launchCondition).toBeDefined();
    const resolvedByNode = execFileSync(
      process.execPath,
      ['--conditions', String(launchCondition), '--input-type=module', '-e', script],
      { cwd: proj, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] },
    )
      .trim()
      .split('\n');
    expect(found.map(d => d.name)).toEqual(names);
    expect(found.map(d => pathToFileURL(d.source).href)).toEqual(resolvedByNode);
    expect(resolvedByNode[names.indexOf('plugin-launch-condition')]).toMatch(/launch\.mjs$/);
    for (const desc of found) expect((await loader.load(desc, loaderLogger))?.name).toBe(desc.name);
    expect(warns.filter(w => !unresolvable.some(([name]) => w.includes(`"${name}"`)))).toEqual([]);
  });

  it('exports 解不出可用目标（没有 "."、只有 require 条件、目标文件不存在、目标不以 ./ 开头、命中的条件值是 null 或无效、目标落到包目录之外、同一层两种键混着、解析走到的条件对象里有数字键）：Node 同样导入不了，逐个 warn 入口无法解析并跳过', async () => {
    const found = await createNodeModulesPluginLoader(proj).discover(loaderLogger);
    const names = unresolvable.map(([name]) => name);
    const script = `for (const n of ${JSON.stringify(names)}) console.log(await import(n).then(() => 'imported', e => e.code))`;
    const byNode = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: proj,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .trim()
      .split('\n');
    expect(byNode).toHaveLength(names.length);
    expect(byNode).not.toContain('imported');
    for (const [name] of unresolvable) {
      expect(found.some(d => d.name === name)).toBe(false);
      expect(warns.filter(w => w.includes(`"${name}"`) && w.includes('入口无法解析'))).toHaveLength(1);
    }
  });

  it('扫 packages 目录的加载器按同一份规则解析入口：与 node_modules 加载器得到同样的入口，解不出的同样 warn 并跳过', async () => {
    const entries = (found: PluginDescriptor[]) => Object.fromEntries(found.map(d => [d.name, d.source]));
    const fromModules = entries(await createNodeModulesPluginLoader(proj).discover(loaderLogger));
    warns.length = 0;
    expect(entries(await createFsPluginLoader(join(proj, 'node_modules')).discover(loaderLogger))).toEqual(fromModules);
    for (const [name] of unresolvable) {
      expect(warns.filter(w => w.includes(`"${name}"`) && w.includes('入口无法解析'))).toHaveLength(1);
    }
  });

  // 本进程启动时没带这个参数：另起两个带着它的 Node，一个按包名 import 作对照，一个经 tsx 跑入口解析
  it('启动参数显式给的 --conditions=require 也算在内：与带着它的 Node 对包名 import 解析到的是同一个文件', () => {
    const dir = join(proj, 'node_modules', 'plugin-require-condition');
    writePkg(join(proj, 'node_modules'), 'plugin-require-condition', {
      keywords: ['aalis-plugin'],
      exports: { require: './req.mjs', import: './esm.mjs' },
    });
    for (const file of ['req.mjs', 'esm.mjs']) writeFileSync(join(dir, file), entry('plugin-require-condition'));
    const node = (cwd: string, args: string[]): string =>
      execFileSync(process.execPath, ['--conditions=require', ...args], { cwd, encoding: 'utf-8' }).trim();
    const byNode = node(proj, [
      '--input-type=module',
      '-e',
      'console.log(import.meta.resolve("plugin-require-condition"))',
    ]);
    const source = pathToFileURL(join(repoRoot, 'packages', 'runtime', 'src', 'node-modules-loader.ts')).href;
    const ours = node(repoRoot, [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `const { packageEntry, readManifest } = await import(${JSON.stringify(source)});\n` +
        `const dir = ${JSON.stringify(dir)};\nconsole.log(packageEntry(dir, readManifest(dir)));`,
    ]);
    expect(byNode).toMatch(/req\.mjs$/);
    expect(pathToFileURL(ours).href).toBe(byNode);
  });

  /** 把这些包（[包名, package.json 字段, 包内文件]）写进 proj，作为安装集仅有的依赖，交回包名 */
  function writePlugins(packages: Array<[string, Record<string, unknown>, string[]]>): string[] {
    const nm = join(proj, 'node_modules');
    for (const [name, fields, files] of packages) {
      writePkg(nm, name, { keywords: ['aalis-plugin'], ...fields });
      for (const file of files) {
        mkdirSync(dirname(join(nm, name, file)), { recursive: true });
        writeFileSync(join(nm, name, file), entry(name));
      }
    }
    const names = packages.map(([name]) => name);
    writeFileSync(
      join(proj, 'package.json'),
      JSON.stringify({ name: 'proj', dependencies: Object.fromEntries(names.map(name => [name, '1.0.0'])) }),
    );
    return names;
  }
  /** Node 在 proj 里对各包名 import.meta.resolve 的结果 */
  const resolvedByNode = (names: string[]): string[] =>
    execFileSync(
      process.execPath,
      ['--input-type=module', '-e', `for (const n of ${JSON.stringify(names)}) console.log(import.meta.resolve(n))`],
      { cwd: proj, encoding: 'utf-8' },
    )
      .trim()
      .split('\n');

  // Node 读包清单时去掉开头的 UTF-8 BOM
  it('包清单开头带 BOM：照常发现，入口与 Node 对包名 import 解析到的是同一个文件', async () => {
    const names = writePlugins([['plugin-bom', { exports: { import: './lib/esm.mjs' } }, ['lib/esm.mjs']]]);
    const manifest = join(proj, 'node_modules', 'plugin-bom', 'package.json');
    writeFileSync(manifest, `\uFEFF${readFileSync(manifest, 'utf-8')}`);
    const found = await createNodeModulesPluginLoader(proj).discover(loaderLogger);
    expect(found.map(d => [d.name, pathToFileURL(d.source).href])).toEqual([['plugin-bom', resolvedByNode(names)[0]]]);
  });

  // 没有 exports 时 Node 依次试 main、main.js、main.json、main.node、main/index.js、main/index.json、main/index.node，
  // 都没有再试包根的 index.js、index.json、index.node。每个包放相邻的两个候选（最后一个只放一个），Node 取前一个
  it('没有 exports：找入口的候选与 Node 同一次序', async () => {
    const legacy = { main: 'legacy' };
    const names = writePlugins([
      ['plugin-main-js', legacy, ['legacy.js', 'legacy.json']],
      ['plugin-main-json', legacy, ['legacy.json', 'legacy.node']],
      ['plugin-main-node', legacy, ['legacy.node', 'legacy/index.js']],
      ['plugin-main-index-js', legacy, ['legacy/index.js', 'legacy/index.json']],
      ['plugin-main-index-json', legacy, ['legacy/index.json', 'legacy/index.node']],
      ['plugin-main-index-node', legacy, ['legacy/index.node', 'index.js']],
      ['plugin-root-js', legacy, ['index.js', 'index.json']],
      ['plugin-root-json', {}, ['index.json', 'index.node']],
      ['plugin-root-node', {}, ['index.node']],
    ]);
    const found = await createNodeModulesPluginLoader(proj).discover(loaderLogger);
    expect(found.map(d => pathToFileURL(d.source).href)).toEqual(resolvedByNode(names));
  });
});

// 包名是插件的身份，包清单是从盘上读进来的：没写 name（或不是字符串）的包在扫目录时就拒掉，不交给发现驱动
describe('扫 packages 目录：包清单没写 name', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-loader-nameless-')));
    writePkg(
      root,
      'zz-named',
      { main: 'index.mjs', keywords: ['aalis-plugin'] },
      'export default { name: "zz-named", apply() {} };\n',
    );
    for (const [dir, name] of [
      ['zz-nameless', undefined],
      ['zz-numeric', 7],
    ] as const) {
      mkdirSync(join(root, dir));
      writeFileSync(
        join(root, dir, 'package.json'),
        JSON.stringify({ name, main: 'index.mjs', keywords: ['aalis-plugin'] }),
      );
      writeFileSync(join(root, dir, 'index.mjs'), `export default { name: "${dir}", apply() {} };\n`);
    }
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('记 error 点名目录并跳过，同一批里其余插件照常加载', async () => {
    const { logger, errors } = capturingLogger();
    const app = new App({ logger });
    try {
      await createPluginDiscovery(app, createFsPluginLoader(root), createConfigStore({})).loadAll();
      expect(app.plugins.getStatus().map(p => p.instanceId)).toEqual(['zz-named']);
      for (const dir of ['zz-nameless', 'zz-numeric']) {
        expect(errors.filter(e => e.includes(`"${dir}"`) && e.includes('name'))).toHaveLength(1);
      }
    } finally {
      await app.stop();
    }
  });

  it('name 是空串的照常交给发现驱动，由包名的规则拒载、原因按包名问得到', async () => {
    mkdirSync(join(root, 'zz-empty'));
    writeFileSync(
      join(root, 'zz-empty', 'package.json'),
      JSON.stringify({ name: '', main: 'index.mjs', keywords: ['aalis-plugin'] }),
    );
    writeFileSync(join(root, 'zz-empty', 'index.mjs'), 'export default { name: "", apply() {} };\n');
    const app = new App({ logger: silentLogger() });
    try {
      const discovery = createPluginDiscovery(app, createFsPluginLoader(root), createConfigStore({}));
      await discovery.loadAll();
      expect(app.plugins.getStatus().map(p => p.instanceId)).toEqual(['zz-named']);
      expect(discovery.loadFailure('')).toBeDefined();
    } finally {
      await app.stop();
    }
  });
});

// 包清单与包目录是从盘上读进来的：一个包查到一半出错只跳过它，同一次发现里别的包照常交出
describe('一个读坏的包不连累同一次发现', () => {
  let proj: string;

  beforeEach(() => {
    proj = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-loader-broken-')));
    const nm = join(proj, 'node_modules');
    writePkg(
      nm,
      'zz-good',
      { main: 'index.mjs', keywords: ['aalis-plugin'] },
      'export default { name: "zz-good", apply() {} };\n',
    );
    // 包清单的内容不是对象
    mkdirSync(join(nm, 'zz-null'));
    writeFileSync(join(nm, 'zz-null', 'package.json'), 'null');
    // 不是插件、依赖 core，关键词里有不是字符串的：照常判成疑似漏写关键词
    writePkg(nm, 'zz-keywords', { peerDependencies: { '@aalis/core': '*' }, keywords: ['x', 2] });
    // 入口是指向自己的符号链接：看它是不是文件时文件系统报错
    writePkg(nm, 'zz-loop', { main: 'entry.mjs', keywords: ['aalis-plugin'] });
    symlinkSync('entry.mjs', join(nm, 'zz-loop', 'entry.mjs'));
    const names = ['zz-good', 'zz-null', 'zz-keywords', 'zz-loop'];
    writeFileSync(
      join(proj, 'package.json'),
      JSON.stringify({ name: 'proj', dependencies: Object.fromEntries(names.map(name => [name, '1.0.0'])) }),
    );
  });

  afterEach(() => {
    rmSync(proj, { recursive: true, force: true });
  });

  it.each([
    ['node_modules 加载器', () => createNodeModulesPluginLoader(proj)],
    ['扫 packages 目录的加载器', () => createFsPluginLoader(join(proj, 'node_modules'))],
  ])('%s：出错的记一条 error 点名并跳过，包清单不是对象的不算包，好的照常交出', async (_label, loader) => {
    const { logger, warns, errors } = capturingLogger();
    expect((await loader().discover(logger)).map(d => d.name)).toEqual(['zz-good']);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('"zz-loop"');
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('"zz-keywords"');
    expect(warns[0]).toContain('缺 "aalis-plugin"');
  });
});

// 按安装集定位包目录与 Node 的 node_modules 上溯同一规则：最近的那个存在的文件夹就是这个包
describe('按安装集定位包目录', () => {
  let proj: string;

  beforeEach(() => {
    proj = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-loader-locate-')));
    writePkg(
      join(proj, 'node_modules'),
      'zz-good',
      { main: 'index.mjs', keywords: ['aalis-plugin'] },
      'export default { name: "zz-good", apply() {} };\n',
    );
  });

  afterEach(() => {
    rmSync(proj, { recursive: true, force: true });
  });

  it('最近的同名文件夹就是这个包：没有包清单的不是插件、安静跳过，不接着上溯装更上层的那一份；同名的是文件时接着上溯', async () => {
    const child = join(proj, 'child');
    const nearest = join(child, 'node_modules', 'zz-good');
    mkdirSync(join(child, 'node_modules'), { recursive: true });
    writeFileSync(join(child, 'package.json'), JSON.stringify({ name: 'child', dependencies: { 'zz-good': '1.0.0' } }));
    const byNode = (): string =>
      execFileSync(process.execPath, ['--input-type=module', '-e', 'console.log(import.meta.resolve("zz-good"))'], {
        cwd: child,
        encoding: 'utf-8',
      }).trim();
    const { logger, warns, errors } = capturingLogger();
    const discover = async () =>
      (await createNodeModulesPluginLoader(child).discover(logger)).map(d => pathToFileURL(d.source).href);

    writeFileSync(nearest, '');
    expect(await discover()).toEqual([byNode()]);
    expect(byNode()).toBe(pathToFileURL(join(proj, 'node_modules', 'zz-good', 'index.mjs')).href);

    rmSync(nearest);
    mkdirSync(nearest);
    writeFileSync(join(nearest, 'index.js'), 'module.exports = "local";\n');
    expect(byNode()).toBe(pathToFileURL(join(nearest, 'index.js')).href);
    expect(await discover()).toEqual([]);
    expect([...warns, ...errors]).toEqual([]);
  });

  // 正在卸载或替换的包：定位它的两次文件操作之间文件夹被移走
  it('定位一个依赖的途中它的文件夹被移走：只少了这一个，别的包照常交出', async () => {
    writePkg(
      join(proj, 'node_modules'),
      'zz-moving',
      { main: 'index.mjs', keywords: ['aalis-plugin'] },
      'export default { name: "zz-moving", apply() {} };\n',
    );
    writeFileSync(
      join(proj, 'package.json'),
      JSON.stringify({ name: 'proj', dependencies: { 'zz-moving': '1.0.0', 'zz-good': '1.0.0' } }),
    );
    const moving = join(proj, 'node_modules', 'zz-moving');
    const originals = { existsSync: fs.existsSync, realpathSync: fs.realpathSync, statSync: fs.statSync };
    let moved = false;
    // 头一次碰到这个文件夹的文件操作做完，就把它移走
    for (const [name, original] of Object.entries(originals)) {
      Object.assign(fs, {
        [name]: (path: fs.PathLike, ...rest: unknown[]) => {
          const result = (original as (...args: unknown[]) => unknown)(path, ...rest);
          if (!moved && String(path).startsWith(moving)) {
            moved = true;
            rmSync(moving, { recursive: true });
          }
          return result;
        },
      });
    }
    syncBuiltinESMExports();
    let found: Promise<PluginDescriptor[]>;
    // discover 里没有等待：换掉的文件操作只在这一段同步代码里生效，不碰到用例运行器自己的
    try {
      found = createNodeModulesPluginLoader(proj).discover(capturingLogger().logger);
    } finally {
      Object.assign(fs, originals);
      syncBuiltinESMExports();
    }
    expect((await found).map(d => d.name)).toEqual(['zz-good']);
    expect(moved).toBe(true);
  });
});

// 两个加载器都把读到的包清单随条目交出：发现驱动据它回答包声明要提供的服务，没在跑的插件也认得出
describe('加载器交出包清单', () => {
  let proj: string;

  beforeEach(() => {
    proj = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-loader-manifest-')));
    writePkg(
      join(proj, 'node_modules'),
      'plugin-declares',
      { main: 'index.mjs', keywords: ['aalis-plugin'], aalis: { service: { provides: ['zz-declared-svc'] } } },
      'export default { name: "plugin-declares", apply() {} };\n',
    );
    writeFileSync(
      join(proj, 'package.json'),
      JSON.stringify({ name: 'proj', dependencies: { 'plugin-declares': '1.0.0' } }),
    );
  });

  afterEach(() => {
    rmSync(proj, { recursive: true, force: true });
  });

  it.each([
    ['node_modules 加载器', () => createNodeModulesPluginLoader(proj)],
    ['扫 packages 目录的加载器', () => createFsPluginLoader(join(proj, 'node_modules'))],
  ])('%s：停用的插件也按包清单答出它声明要提供的服务', async (_label, loader) => {
    const app = new App({ logger: silentLogger() });
    try {
      const discovery = createPluginDiscovery(
        app,
        loader(),
        createConfigStore({ disabledPlugins: ['plugin-declares'] }),
      );
      await discovery.loadAll();
      expect(app.plugins.getPlugin('plugin-declares')?.state).toBe('disabled');
      expect(discovery.declaredProvides('plugin-declares')).toEqual(['zz-declared-svc']);
    } finally {
      await app.stop();
    }
  });
});

// 两份 @aalis/core：加载器在 import 之前核对插件解析到的 core 是否宿主那份，不是就拒载该插件，
// 由 App 逐插件记 error、其余插件照常加载。宿主那份经 hostCoreDir 注入，不依赖仓库真实布局。
describe('两份 @aalis/core', () => {
  let base: string;
  let proj: string;
  let hostCore: string;
  let theirCore: string;

  /** 在 dir 下手写一份 node_modules/@aalis/core：检测只看目录布局，有 package.json 即可 */
  function writeCore(dir: string, version: string): string {
    const coreDir = join(dir, 'node_modules', '@aalis', 'core');
    mkdirSync(coreDir, { recursive: true });
    writeFileSync(join(coreDir, 'package.json'), JSON.stringify({ name: '@aalis/core', version }));
    return realpathSync(coreDir);
  }

  const pluginMeta = { main: 'index.mjs', keywords: ['aalis-plugin'] };

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-two-core-')));
    proj = join(base, 'proj');
    mkdirSync(proj);
    hostCore = writeCore(proj, '0.0.1-host');
    const nm = join(proj, 'node_modules');
    // 同一份：不带嵌套副本，上溯到项目那份（入口不 import core，能真正加载）
    writePkg(nm, 'plugin-same', pluginMeta, 'export default { name: "plugin-same", apply() {} };\n');
    // 同一份：嵌套副本是指向项目那份的符号链接（realpath 相同）
    writePkg(nm, 'plugin-linked-core', pluginMeta, 'export default { name: "plugin-linked-core", apply() {} };\n');
    mkdirSync(join(nm, 'plugin-linked-core', 'node_modules', '@aalis'), { recursive: true });
    symlinkSync(hostCore, join(nm, 'plugin-linked-core', 'node_modules', '@aalis', 'core'));
    // 另一份：本地插件目录以符号链接装进项目，目录里自带一份 core（devDependencies 装的）。
    // 入口 import 的 core 没有入口文件，import 必失败——检测若未在 import 之前拦下，错误文案对不上。
    writePkg(
      base,
      'my-plugin',
      { ...pluginMeta, name: 'plugin-dup' },
      "import { definePlugin } from '@aalis/core';\nexport default definePlugin({ name: 'plugin-dup', apply() {} });\n",
    );
    theirCore = writeCore(join(base, 'my-plugin'), '0.0.2-plugin');
    symlinkSync(join(base, 'my-plugin'), join(nm, 'plugin-dup'));
    writeFileSync(
      join(proj, 'package.json'),
      JSON.stringify({
        name: 'proj',
        dependencies: { 'plugin-same': '1.0.0', 'plugin-linked-core': '1.0.0', 'plugin-dup': 'file:../my-plugin' },
      }),
    );
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('插件解析到另一份 core：load / reload 在 import 之前拒绝，错误写明两份的路径与版本', async () => {
    const loader = createNodeModulesPluginLoader(proj, { hostCoreDir: hostCore });
    const desc = (await loader.discover(loaderLogger)).find(d => d.name === 'plugin-dup');
    if (!desc) throw new Error('plugin-dup 未被发现');
    for (const attempt of [loader.load(desc, loaderLogger), loader.reload?.(desc, loaderLogger)]) {
      const message = await Promise.resolve(attempt).then(
        () => '未拒绝',
        (e: Error) => e.message,
      );
      expect(message).toContain('插件 "plugin-dup" 解析到另一份 @aalis/core');
      for (const part of [theirCore, '0.0.2-plugin', hostCore, '0.0.1-host']) expect(message).toContain(part);
    }
  });

  it('插件解析到同一份 core（上溯到宿主那份 / 嵌套副本是指向它的符号链接）：照常加载', async () => {
    const loader = createNodeModulesPluginLoader(proj, { hostCoreDir: hostCore });
    const found = await loader.discover(loaderLogger);
    for (const name of ['plugin-same', 'plugin-linked-core']) {
      const desc = found.find(d => d.name === name);
      if (!desc) throw new Error(`${name} 未被发现`);
      expect((await loader.load(desc, loaderLogger))?.name).toBe(name);
    }
  });

  // consoleSink: false 时宿主仍装 minLevel=warn 的 stderr sink：拒载是 error，必须打到 stderr，
  // 不能只剩下游「某服务不可用」。
  it('App 记下的拒载 error 经 minLevel=warn 的 stderr sink 可见，其余插件照常加载', async () => {
    const errCaptured: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      errCaptured.push(args.map(String).join(' '));
    };
    const handle = installConsoleSink({ target: 'stderr', minLevel: 'warn' });
    const app = new App({ logger: new DefaultLogger('app', 'info', logHub) });
    try {
      await createPluginDiscovery(
        app,
        createNodeModulesPluginLoader(proj, { hostCoreDir: hostCore }),
        createConfigStore({}),
      ).loadAll();
      const hit = errCaptured.find(line => line.includes('另一份 @aalis/core'));
      expect(hit).toContain('ERROR');
      expect(hit).toContain('加载插件 "plugin-dup" 失败');
      expect(app.plugins.getPlugin('plugin-dup')).toBeUndefined();
      expect(app.plugins.getPlugin('plugin-same')).toBeDefined();
      expect(app.plugins.getPlugin('plugin-linked-core')).toBeDefined();
      expect(errCaptured.some(line => line.includes('INFO'))).toBe(false);
    } finally {
      await app.stop();
      handle.dispose();
      console.error = originalError;
    }
  });
});
