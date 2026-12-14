import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { basename, dirname, join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { declaresPlugin, pluginDefinitionOf } from '@aalis/api-plugin-source';
import type { Logger, PluginDefinition, PluginDescriptor, PluginLoader } from '@aalis/core';
import { assertAbsolute } from './data-dir.js';

// ============================================================
// NodeModulesPluginLoader —— 从 node_modules 解析并加载插件
// ============================================================
//
// 独立部署（纯 npm 装 Aalis）用的加载器：读安装集 package.json 的 dependencies 与 optionalDependencies，逐个按 Node 的
// ESM 解析规则（node_modules 上溯定位包目录、入口取 import 条件）找到已装的插件并 dynamic import。
// 包是不是插件只认 aalis-plugin 关键词（@aalis/api-plugin-source 的 declaresPlugin）。

/** 包目录 `dir` 的包清单（package.json，与 Node 一样不看开头的 BOM）；没有、读不了或解析不出时为 null */
export function readManifest(dir: string): Record<string, unknown> | null {
  try {
    const text = readFileSync(join(dir, 'package.json'), 'utf-8').replace(/^\uFEFF/, '');
    return JSON.parse(text) as Record<string, unknown> | null;
  } catch {
    return null;
  }
}

/**
 * 从已导入模块取出定义，形状不对必须 warn（定义 name 与包名不一致由发现驱动拒载）。
 * 判定本身在 `@aalis/api-plugin-source` 的 `pluginDefinitionOf`；两加载器共用本包装，告警文案只有这一份。
 */
export function loadPluginDefinition(ns: unknown, pkgName: string, logger: Logger): PluginDefinition | null {
  const def = pluginDefinitionOf(ns);
  if (!def) {
    logger.warn(
      `插件 "${pkgName}" 的入口没有默认导出插件定义，将被跳过——入口须 \`export default definePlugin({ … })\``,
    );
  }
  return def;
}

/**
 * 按 Node 的 node_modules 逐级上溯规则，找出从 `start` 目录解析到的包 `name` 的目录（realpath）：最近的那个存在的文件夹
 * （跟随符号链接之后是目录）就是，不看里面有没有包清单。与 Node 一样，查不到的（不存在、不是目录、读不了、查的途中被移走）
 * 当作这一层没有，接着上溯；不存在是常态（没装的依赖逐层都没有），这一种不经异常。只看目录布局、不走 exports，结果不受
 * 入口条件与 exports 是否开放 `./package.json` 影响；找不到返回 undefined。
 */
function packageDirFrom(start: string, name: string): string | undefined {
  for (let dir = realpathSync(start); ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);
    try {
      if (statSync(candidate, { throwIfNoEntry: false })?.isDirectory()) return realpathSync(candidate);
    } catch {
      // 读不了，或查到一半被移走：这一层没有
    }
    if (dirname(dir) === dir) return undefined;
  }
}

/**
 * import() 解析包入口时匹配的条件：Node 此刻用的那一组，内置的几项加上启动参数与 NODE_OPTIONS 里 `--conditions` 给的。
 * Node 没有直接交出这一组的接口：登记一个解析钩子、做一次 require 的解析，钩子拿到的就是 require 用的那一组。它与 import 的
 * 只差内置的那一项：require 用的那一组里内置的 `require` 是第一次出现的那个，换成 `import`；启动参数另给的 `require` 另占
 * 一项，import 也匹配它。`default` 总是匹配，不在 Node 给的那一组里
 */
const IMPORT_CONDITIONS: ReadonlySet<string> = (() => {
  let seen: readonly string[] = [];
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      seen = context.conditions;
      return nextResolve(specifier, context);
    },
  });
  try {
    createRequire(import.meta.url).resolve('node:module');
  } finally {
    hooks.deregister();
  }
  const builtin = seen.indexOf('require');
  return new Set([...seen.filter((_, i) => i !== builtin), 'import', 'default']);
})();

/**
 * exports 目标开头的 `./` 之后不许有的路径段：`.`、`..`、`node_modules`，大小写不敏感，各字符的百分号写法也算，`/` 与 `\`
 * 都是分隔。与 Node 判无效目标用的是同一个式子（空的路径段 Node 只告警、照常解析，不在其内）
 */
const INVALID_SEGMENT =
  /(^|\\|\/)((\.|%2e)(\.|%2e)?|(n|%6e|%4e)(o|%6f|%4f)(d|%64|%44)(e|%65|%45)(_|%5f)(m|%6d|%4d)(o|%6f|%4f)(d|%64|%44)(u|%75|%55)(l|%6c|%4c)(e|%65|%45)(s|%73|%53))(\\|\/|$)/i;

/**
 * 条件对象里使包配置无效的数字键：转成数再转回字符串还是它本身、不小于 0、小于 2^32−1 的，小数也算（如 `0`、`1.5`）。
 * 与 Node 判这种键用的是同一个式子
 */
const isNumericKey = (key: string): boolean => {
  const value = Number(key);
  return String(value) === key && value >= 0 && value < 0xffff_ffff;
};

/**
 * exports 的一个目标按 import 条件取值，照 Node 的规则交回四种结果：目标解析出的地址（命中）、null（到此为止，没有入口）、
 * undefined（这一支没有匹配的条件，接着看下一支）、false（无效的包配置，整次解析失败）。
 *
 * - 字符串目标是相对包目录 `home`（以 / 结尾的地址）的地址（%20 是空格），须以 `./` 开头、其后没有不许有的路径段
 *   （{@link INVALID_SEGMENT}）、解析出来落在包目录里，否则是无效目标；null 与字符串、数组、对象之外的值（数字、布尔）
 *   同样到此为止
 * - 条件对象先看键：有数字键（{@link isNumericKey}）的是无效的包配置；没有就依键序看匹配的条件，第一个结果不是 undefined
 *   的算数。只有解析走到的条件对象才看，没走到的分支里有数字键不算
 * - 数组依次回退，null（含无效目标）与 undefined 的项都接着看下一项，无效的包配置就此停下；都没命中时，各项全是 undefined
 *   的这一支算没有匹配，否则（含空数组）到此为止
 */
function exportTarget(target: unknown, home: string): URL | null | undefined | false {
  if (typeof target === 'string') {
    if (!target.startsWith('./') || INVALID_SEGMENT.test(target.slice(2))) return null;
    const url = new URL(target, home);
    return url.href.startsWith(home) ? url : null;
  }
  if (Array.isArray(target)) {
    let end = target.length === 0;
    for (const item of target) {
      const hit = exportTarget(item, home);
      if (hit || hit === false) return hit;
      end ||= hit === null;
    }
    return end ? null : undefined;
  }
  if (target === null || typeof target !== 'object') return null;
  if (Object.keys(target).some(isNumericKey)) return false;
  for (const [condition, value] of Object.entries(target)) {
    if (!IMPORT_CONDITIONS.has(condition)) continue;
    const hit = exportTarget(value, home);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

const isFile = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;

/**
 * 包入口的绝对路径；import() 对包名解析得出入口时，与它解析到的是同一个文件：有 exports 时取 `"."` 的 import 条件目标，
 * exports 同一层既有以 `.` 打头的键又有不以 `.` 打头的、或解析走到的条件对象里有数字键的没有入口（Node 判为无效的包配置，
 * 见 {@link exportTarget}）；没有 exports 时与 Node 同一次序，
 * 依次试 main、main.js、main.json、main.node、main/index.js、main/index.json、main/index.node，再试包根的 index.js、
 * index.json、index.node（取到 .json、.node 的，导入时与 Node 一样失败）。文件不存在返回 undefined。
 */
export function packageEntry(dir: string, meta: Record<string, unknown>): string | undefined {
  const { exports, main } = meta;
  if (exports !== undefined && exports !== null) {
    // 键以 . 开头的是子路径表，取其中的 "."；键都不以 . 开头时 exports 本身就是 "." 的目标（字符串、数组或条件对象）
    const keys = typeof exports === 'object' && !Array.isArray(exports) ? Object.keys(exports) : [];
    const subpaths = keys.filter(key => key.startsWith('.')).length;
    if (subpaths > 0 && subpaths < keys.length) return undefined;
    const url = exportTarget(
      subpaths > 0 ? (exports as Record<string, unknown>)['.'] : exports,
      `${pathToFileURL(dir).href}/`,
    );
    if (!url) return undefined;
    const file = fileURLToPath(url);
    return isFile(file) ? file : undefined;
  }
  const guesses =
    typeof main === 'string' && main
      ? ['', '.js', '.json', '.node', '/index.js', '/index.json', '/index.node'].map(suffix => main + suffix)
      : [];
  return [...guesses, 'index.js', 'index.json', 'index.node'].map(file => join(dir, file)).find(isFile);
}

/**
 * 包目录 `dir` 是装得上的插件包时交回它的描述符（包目录记在 `metadata.dir`），否则 undefined。几个加载器共用，认法与出声
 * 只有这一份：
 *
 * - 没有包清单的不算包；不带 aalis-plugin 关键词的不收。其中依赖 core 却不带任何 aalis-* 类型词的疑似漏写了关键词
 *   （契约、前端、工具库各有其词，带了就不是漏写），warn：「装了没反应」最常见的来路
 * - 入口（{@link packageEntry}）解不出的 warn、不收
 * - 插件名取包清单的 name；没写或不是字符串的取 `fallbackName`，没给就记 error、不收：包名是插件的身份
 * - 包清单与包目录是从盘上读进来的：查这一个包时出错（如入口所在的目录读不了）记 error、不收，同一次发现里别的包照常
 *
 * 出声时称呼这个包用 `fallbackName`，没给时用包目录名。
 *
 * @param manifest 从 `dir` 读出的包清单（{@link readManifest}），读不出时为 null
 * @param fallbackName 包清单没写 name 时的插件名：node_modules 加载器给依赖名，扫目录的不给
 */
export function pluginPackage(
  logger: Logger,
  dir: string,
  manifest: Record<string, unknown> | null,
  fallbackName?: string,
): PluginDescriptor | undefined {
  const label = fallbackName ?? basename(dir);
  try {
    if (!manifest) return undefined;
    if (!declaresPlugin(manifest)) {
      const peers = { ...(manifest.peerDependencies as object), ...(manifest.dependencies as object) };
      const keywords: unknown[] = Array.isArray(manifest.keywords) ? manifest.keywords : [];
      if ('@aalis/core' in peers && !keywords.some(k => typeof k === 'string' && k.startsWith('aalis-'))) {
        logger.warn(`依赖 "${label}" 疑似 Aalis 插件但 keywords 缺 "aalis-plugin"，不会被加载——若确为插件请补关键词`);
      }
      return undefined;
    }
    const entry = packageEntry(dir, manifest);
    if (!entry) {
      logger.warn(
        `插件 "${label}" 入口无法解析（exports 的 "." 没有 import 条件可用的目标，或入口文件不存在：main 写错、没有构建、产物未打进 files），跳过`,
      );
      return undefined;
    }
    const name = typeof manifest.name === 'string' ? manifest.name : fallbackName;
    if (name === undefined) {
      logger.error(`插件包目录 "${label}" 的 package.json 没有写 name（或 name 不是字符串），已拒绝加载`);
      return undefined;
    }
    return { name, source: entry, manifest, metadata: { dir } };
  } catch (err) {
    logger.error(`包 "${label}"（${dir}）查到一半出错，已跳过:`, err);
  }
  return undefined;
}

/**
 * 宿主那份 @aalis/core：runtime 用它创建 App，从本文件所在目录按同一规则算一次。
 * 算不到（如被打包内联、import.meta.url 不是文件 URL）为 undefined，检测随之跳过，不误报。
 */
export const HOST_CORE_DIR: string | undefined = (() => {
  try {
    return packageDirFrom(dirname(fileURLToPath(import.meta.url)), '@aalis/core');
  } catch {
    return undefined;
  }
})();

/**
 * 插件解析到的 @aalis/core 不是宿主那份时拒绝加载该插件（抛错），须在 import 插件之前调用。
 *
 * 依赖树允许同名包存在多份，两份 core 同处一个进程时，一份造的服务描述符另一份不认，错误类的
 * instanceof 也对不上。最常见的来路是本地插件目录被装成符号链接：插件目录自带的
 * devDependencies 里那份 core 成了它运行时解析到的那份。错误由宿主的插件发现（createPluginDiscovery
 * 的 importAll）逐插件接住并记 error，其余插件照常加载。两加载器共用。
 *
 * @param hostCoreDir 宿主那份 core 的包目录（realpath）；undefined 时跳过
 * @param pluginDir 插件包目录，即两加载器 discover 写进描述符的 `metadata.dir`；缺失时跳过
 */
function assertSameCore(hostCoreDir: string | undefined, pluginDir: unknown, pluginName: string): void {
  if (!hostCoreDir || typeof pluginDir !== 'string') return;
  const theirs = packageDirFrom(pluginDir, '@aalis/core');
  if (!theirs || theirs === hostCoreDir) return;
  const version = (dir: string) => String(readManifest(dir)?.version ?? '版本未知');
  throw new Error(
    `插件 "${pluginName}" 解析到另一份 @aalis/core（${version(theirs)}：${theirs}），` +
      `宿主用的是 ${version(hostCoreDir)}：${hostCoreDir}。@aalis/core 只能装一份：` +
      '插件应把 @aalis/core 写进 peerDependencies 而非 dependencies；本地目录安装改用 npm install --install-links 或 pnpm add file:；' +
      '排查用 npm query "#@aalis/core" / pnpm why @aalis/core',
  );
}

/**
 * 重新导入的模块地址上带的查询参数，值是代号。名字取插件一般不会用到的：插件引自己的模块时带的查询参数原样留着，
 * 只有同名的这一个会被换成代号
 */
const GENERATION = 'host-generation';

/** 每次重新导入开的一代：代号 → 包目录的地址（以 / 结尾）。只增不减：ES 模块卸不掉，换下的一代留在进程里 */
const generations = new Map<string, string>();

/**
 * 地址 `href` 带上代号 `generation`：查询串按 `&` 拆开，去掉名字是 {@link GENERATION} 的项，末尾接上这一代的，别的项
 * 原文不动（交给 URLSearchParams 整串重写的话，`?flag` 与 `?flag=` 都写成 `?flag=`，两个模块并成一个）。名字与解析钩子
 * 读代号时一样按 URLSearchParams 的解法认，百分号写法也算；每一项前面补一个问号再交给它：它把字符串开头的一个问号当成
 * 查询串的前缀去掉，不补的话名字自己以问号打头的一项（`?host-generation`）会被认成代号
 */
export function withGeneration(href: string, generation: string): string {
  const url = new URL(href);
  const params = url.search ? url.search.slice(1).split('&') : [];
  url.search = [
    ...params.filter(param => !new URLSearchParams(`?${param}`).has(GENERATION)),
    `${GENERATION}=${generation}`,
  ].join('&');
  return url.href;
}

/**
 * 给包开新的一代，交回带代号的入口地址。模块解析钩子在第一次开代时登记：发起导入的模块带着某一代的代号、解析结果又落在
 * 这一代的包目录里时，给结果带上同一个代号。于是这一代从入口起、包目录里的 ES 模块（含嵌在里面的 node_modules）
 * 全部重新求值，读的是盘上现在的文件；包目录之外的依赖照常解析，全进程仍只有一份。CommonJS 模块按文件名记在 `require`
 * 的缓存里，地址上的代号管不到：开新的一代时把文件落在包目录里的从缓存里删掉，这一代里同样从盘上重新求值。CommonJS 模块里
 * 用动态 import() 引的包内 ES 模块不在其内：发起导入的 CommonJS 模块的地址上不带代号，钩子认不出它属于哪一代，拿到的仍是
 * 上一次的那一份。
 *
 * @param dir 包目录；解析结果与 `require` 缓存里的文件名都是解开符号链接之后的，所以取它的真实路径
 */
function freshEntry(entry: string, dir: string): string {
  if (generations.size === 0) {
    registerHooks({
      resolve(specifier, context, nextResolve) {
        const result = nextResolve(specifier, context);
        const generation = context.parentURL ? new URL(context.parentURL).searchParams.get(GENERATION) : null;
        if (generation === null) return result;
        const root = generations.get(generation);
        if (!root || !result.url.startsWith(root)) return result;
        return { ...result, url: withGeneration(result.url, generation) };
      },
    });
  }
  const home = realpathSync(dir);
  const generation = String(generations.size + 1);
  generations.set(generation, `${pathToFileURL(home).href}/`);
  const { cache } = createRequire(import.meta.url);
  for (const file of Object.keys(cache)) {
    if (file.startsWith(home + sep)) delete cache[file];
  }
  return withGeneration(pathToFileURL(entry).href, generation);
}

/**
 * 两加载器共用的 load / reload：先经 {@link assertSameCore} 核对 core 是宿主那份，再动态 import 入口并取出定义。
 * `fresh`（reload）时经 {@link freshEntry} 导入：包可能在本进程导入过，按原地址再导入拿到的是缓存里的旧模块。
 * 包目录由两加载器的 discover 写在描述符的 `metadata.dir`
 */
export async function importPluginDefinition(
  desc: PluginDescriptor,
  hostCoreDir: string | undefined,
  logger: Logger,
  fresh: boolean,
): Promise<PluginDefinition | null> {
  const dir = desc.metadata?.dir;
  assertSameCore(hostCoreDir, dir, desc.name);
  const url = fresh ? freshEntry(desc.source, dir as string) : pathToFileURL(desc.source).href;
  return loadPluginDefinition(await import(url), desc.name, logger);
}

/**
 * 创建一个从项目 node_modules 解析插件的 PluginLoader。
 *
 * @param projectDir 安装集目录（含 package.json 与 node_modules）的绝对路径
 * @param opts.hostCoreDir 宿主那份 @aalis/core 的包目录，默认 {@link HOST_CORE_DIR}；插件解析到的 core 与它不同即拒绝加载
 *
 * - `discover()`：读 projectDir/package.json 的 dependencies + optionalDependencies，
 *   按 node_modules 上溯定位每个依赖的包目录，是插件包的收（{@link pluginPackage}）
 * - `load()` / `reload()`：见 {@link importPluginDefinition}
 */
export function createNodeModulesPluginLoader(projectDir: string, opts: { hostCoreDir?: string } = {}): PluginLoader {
  assertAbsolute('Install directory', projectDir);
  const hostCoreDir = opts.hostCoreDir === undefined ? HOST_CORE_DIR : realpathSync(opts.hostCoreDir);

  return {
    async discover(logger): Promise<PluginDescriptor[]> {
      const rootPkg = readManifest(projectDir);
      if (!rootPkg) {
        logger.warn(`安装集 ${projectDir} 里没有可读的 package.json，没有可加载的插件`);
        return [];
      }
      const deps = {
        ...(rootPkg.dependencies as Record<string, string>),
        ...(rootPkg.optionalDependencies as Record<string, string>),
      };

      const discovered: PluginDescriptor[] = [];
      for (const dep of Object.keys(deps)) {
        // 未安装保持安静
        const dir = packageDirFrom(projectDir, dep);
        const desc = dir && pluginPackage(logger, dir, readManifest(dir), dep);
        if (desc) discovered.push(desc);
      }
      return discovered;
    },

    load: (desc, logger) => importPluginDefinition(desc, hostCoreDir, logger, false),
    reload: (desc, logger) => importPluginDefinition(desc, hostCoreDir, logger, true),
  };
}
