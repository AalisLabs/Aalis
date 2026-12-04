import { type Dirent, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { declaresPlugin, type PluginDirectory } from '@aalis/api-plugin-source';
import type { App, Logger, PluginDefinition } from '@aalis/core';
import { assertAbsolute } from './data-dir.js';
import { importPluginDefinition, packageEntry } from './node-modules-loader.js';
import {
  moduleDefinitionOf,
  type PluginDescriptor,
  type PluginDiscovery,
  type PluginLoader,
} from './plugin-discovery.js';
import { discoverPluginPackages } from './providers.js';

// ============================================================
// plugin-directories —— 安装集之外的插件目录
//
// 宿主可以把安装集之外的目录接成插件来源（plugin-source 的 addDirectory）：目录下每个真实的子目录是一个插件包，认法与别处
// 相同（包清单带 aalis-plugin 关键词，入口按 import() 的规则解析），发现时排在原加载器交来的之后。接上之后由接它的一方
// 叫宿主对一遍：新出现的装载，构建产物变了的重新导入，不在了的卸下。接哪个目录、什么时候对，宿主不管。
// ============================================================

/** 一个目录下认得出的插件包：名字 → 指纹（{@link fingerprint}） */
type Prints = Map<string, string | undefined>;

/** 接着的一个目录 */
interface AttachedDirectory {
  /** 目录的真实路径 */
  readonly dir: string;
  /** 这份定义是不是从这个目录导入出来的（先前接着同一个目录时导入的也算） */
  holds(definition: PluginDefinition): boolean;
  /** 摘掉：之后的发现不再看它、不再从它导入，它的模块解析钩子注销 */
  detach(): void;
}

interface DirectoryPluginLoader extends PluginLoader {
  /** 接上一个目录（本机绝对路径，须已存在）；它已经接着时抛错。`shared` 见 plugin-source 的 `addDirectory` */
  attach(dir: string, shared: (specifier: string) => boolean): AttachedDirectory;
}

/** 说明符是包名或包名加子路径：相对与绝对路径、`#` 打头的包内别名、带协议的（`node:`、`file:`、`data:`）都不是 */
const isPackage = (specifier: string): boolean => !/^[./#]|^[A-Za-z][A-Za-z0-9+.-]*:/.test(specifier);

/**
 * 在 `primary` 之后接上若干目录下的插件包，目录经 `attach` 接上。
 *
 * - `discover()`：先 `primary` 的，再各目录下的。插件名已被前一份占着的由发现驱动跳过，所以装进安装集的包不会被目录下
 *   同名的包顶掉。
 * - 目录下的包引接目录时的规则（`shared`）说与宿主共用的包时，解析到宿主那一份：每接一个目录登记一个模块解析钩子，
 *   发起导入的模块在这个目录里时，依次从安装集目录、`primary` 上一次发现的各插件包目录解析，第一个解析得出的算数（契约包
 *   往往只是各插件的依赖，从安装集根上解析不到），都解析不到才照常解析。于是包自己文件夹里即使另装了一份也用不到，进程里
 *   仍只有宿主那一份，导入前不必再核对；别的依赖照常取包自己文件夹里的。
 * - 只装真实路径落在这个目录里的模块：符号链接的子目录不收；入口、或这里的模块引的文件经符号链接落到外面的，导入失败
 *   （模块的地址是解开符号链接之后的）。接它的一方管得住往这个目录里写，管不住链接指向的地方：装了它，往那里写就绕过了
 *   这道管束，落到外面的模块引与宿主共用的包也不再经上面那条解析。Node 内置模块与解析到宿主那一份的包不在此限。
 *
 * @param appDir 安装集目录
 */
export function withPluginDirectories(primary: PluginLoader, appDir: string): DirectoryPluginLoader {
  /** 宿主解析自己的包的位置，上一次 discover 时定下 */
  let anchors: string[] = [];
  /** 接着的目录：真实路径 → 它的地址前缀 */
  const attached = new Map<string, string>();
  /** 描述符是从哪个目录发现的 */
  const found = new WeakMap<PluginDescriptor, string>();
  /** 定义是从哪个目录导入的 */
  const origin = new WeakMap<PluginDefinition, string>();

  const importFrom = async (dir: string, desc: PluginDescriptor, logger: Logger, fresh: boolean) => {
    const rootUrl = attached.get(dir);
    if (rootUrl === undefined) throw new Error(`插件 "${desc.name}" 所在的目录 ${dir} 已不是插件来源，不装载`);
    const entry = realpathSync(desc.source);
    if (!pathToFileURL(entry).href.startsWith(rootUrl)) {
      throw new Error(`插件 "${desc.name}" 的入口不在 ${dir} 里（${entry}），不装载`);
    }
    const definition = await importPluginDefinition(desc, undefined, logger, fresh);
    if (definition) origin.set(definition, dir);
    return definition;
  };
  const load = (desc: PluginDescriptor, logger: Logger, fresh: boolean) => {
    const dir = found.get(desc);
    if (dir !== undefined) return importFrom(dir, desc, logger, fresh);
    return fresh && primary.reload ? primary.reload(desc, logger) : primary.load(desc, logger);
  };

  return {
    async discover(logger) {
      const hosted = await primary.discover(logger);
      anchors = [appDir, ...hosted.flatMap(d => (typeof d.metadata?.dir === 'string' ? [d.metadata.dir] : []))].map(
        dir => pathToFileURL(join(dir, 'package.json')).href,
      );
      const mine: PluginDescriptor[] = [];
      for (const dir of [...attached.keys()]) {
        for (const desc of await discoverPluginPackages(dir, logger, false)) {
          found.set(desc, dir);
          mine.push(desc);
        }
      }
      return [...hosted, ...mine];
    },
    load: (desc, logger) => load(desc, logger, false),
    reload: (desc, logger) => load(desc, logger, true),
    attach(given, shared) {
      assertAbsolute('Plugin directory', given);
      const dir = realpathSync(given);
      if (attached.has(dir)) throw new Error(`Plugin directory is already attached: ${dir}`);
      const rootUrl = `${pathToFileURL(dir).href}/`;
      attached.set(dir, rootUrl);
      const hooks = registerHooks({
        resolve(specifier, context, nextResolve) {
          if (!context.parentURL?.startsWith(rootUrl)) return nextResolve(specifier, context);
          if (isPackage(specifier) && shared(specifier)) {
            for (const parentURL of anchors) {
              try {
                return nextResolve(specifier, { ...context, parentURL });
              } catch {
                // 这个位置解析不到，试下一个
              }
            }
          }
          const result = nextResolve(specifier, context);
          if (result.url.startsWith('file:') && !result.url.startsWith(rootUrl)) {
            throw new Error(
              `${dir} 里的模块 ${fileURLToPath(context.parentURL)} 引的 "${specifier}" 不在这个目录里（${fileURLToPath(result.url)}），不装载`,
            );
          }
          return result;
        },
      });
      return {
        dir,
        holds: definition => origin.get(definition) === dir,
        detach() {
          attached.delete(dir);
          hooks.deregister();
        },
      };
    },
  };
}

/** 对一遍时要问的与要做的 */
interface DirectorySyncActions {
  /** 这个名字登记着的是不是这个目录里这一份；别处来的同名插件占着时为 false，没有登记时为 undefined */
  holds(name: string): boolean | undefined;
  rescan(): Promise<unknown>;
  reload(name: string): Promise<unknown>;
  unload(name: string): Promise<unknown>;
}

/**
 * 一个包的指纹：包清单，加上入口所在目录里（不进 node_modules）每个文件的路径、修改时间与大小。入口在 dist 里的包，
 * 构建产物变了指纹才变；入口就在包根的，整个包目录都算。入口解析不出、读到一半目录没了（都是正在构建）时为 undefined
 */
function fingerprint(dir: string, manifest: Record<string, unknown>): string | undefined {
  const lines: string[] = [];
  const add = (file: string): void => {
    const stat = statSync(file, { throwIfNoEntry: false });
    if (stat) lines.push(`${file} ${stat.mtimeMs} ${stat.size}`);
  };
  const walk = (folder: string): void => {
    for (const dirent of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, dirent.name);
      if (!dirent.isDirectory()) add(path);
      else if (dirent.name !== 'node_modules') walk(path);
    }
  };
  try {
    const entry = packageEntry(dir, manifest);
    if (!entry) return undefined;
    add(join(dir, 'package.json'));
    const [home, folder] = [realpathSync(dir), realpathSync(dirname(entry))];
    // 入口所在目录经符号链接落到包目录之外的不进去走，只算入口文件：那里可以是任意大的一棵树，这样的包导入时也会被拒
    if (folder === home || folder.startsWith(`${home}${sep}`)) walk(folder);
    else add(entry);
    return lines.sort().join('\n');
  } catch {
    return undefined;
  }
}

/** `root` 下现在认得出的插件包（真实子目录、包清单读得出、带 aalis-plugin 关键词与名字）：名字 → 指纹 */
function scan(root: string): Prints {
  const seen: Prints = new Map();
  let dirents: Dirent[];
  try {
    dirents = readdirSync(root, { withFileTypes: true });
  } catch {
    // 目录没了：里面的都不在了
    return seen;
  }
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue;
    const dir = join(root, dirent.name);
    let manifest: Record<string, unknown>;
    try {
      manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf-8'));
    } catch {
      // 包清单读不出：不算在
      continue;
    }
    if (declaresPlugin(manifest) && typeof manifest.name === 'string') {
      seen.set(manifest.name, fingerprint(dir, manifest));
    }
  }
  return seen;
}

/**
 * 交回「对一遍」：把 `root`（接着的一个目录）下现在的插件包与上一遍记下的比，按差别调 `actions`，等这些动作落定。
 * 第一遍与 `known` 比，没给时与调本函数时的样子比。
 *
 * - 包的指纹变了（含新出现的）：登记着的是这一份就 `reload`；这个名字没有登记就 `rescan`（一遍里只调一次）；被别处来的
 *   同名插件占着的不动。
 * - 上一遍有、现在认不出了（文件夹删了、包清单读不出或不再是这个名字）：登记着的是这一份就 `unload`。
 * - 文件夹在但指纹算不出（正在构建）：不动，记着的指纹留到算得出时再比。
 */
export function directorySync(root: string, actions: DirectorySyncActions, known = scan(root)): () => Promise<void> {
  return async () => {
    const now = scan(root);
    const work: Promise<unknown>[] = [];
    for (const name of known.keys()) {
      if (!now.has(name) && actions.holds(name)) work.push(actions.unload(name));
    }
    let unregistered = false;
    for (const [name, print] of now) {
      if (print === undefined) now.set(name, known.get(name));
      else if (print !== known.get(name)) {
        const holds = actions.holds(name);
        if (holds) work.push(actions.reload(name));
        else if (holds === undefined) unregistered = true;
      }
    }
    known = now;
    if (unregistered) work.push(actions.rescan());
    await Promise.all(work);
  };
}

/**
 * plugin-source 的 `addDirectory`：把 `dir` 按规则 `shared` 接到 `loader` 上，交回句柄。
 *
 * - `sync()` 对一遍（{@link directorySync}）：新出现的经 `discovery.rescan` 装载，构建产物变了的经 `discovery.reload` 重新
 *   导入，不在了的把这个名字在册的各实例卸下。第一遍当作上一遍什么都没有，目录下现有的包都算新出现。各遍依次做，一遍没
 *   做完时再调的排在它后面；开始停机之后、`remove()` 之后调的不对。
 * - `remove()` 当即摘掉目录（在途的那一遍从此导入不了它的包），把从它装载的插件各实例卸下；在途的那一遍落定之后再卸
 *   一次：摘掉之前已导入、之后才登记上的在这时卸下。等它们都关完。不排在在途的那一遍之后才动手：那一遍可能正等着一个
 *   初始化不返回的插件，要先把它卸下那一遍才落定。
 *
 * 一个动作失败只记下：同一遍里别的动作照常等，交回的 Promise 不拒绝
 */
export function attachPluginDirectory(
  app: App,
  discovery: Pick<PluginDiscovery, 'rescan' | 'reload'>,
  loader: Pick<DirectoryPluginLoader, 'attach'>,
  dir: string,
  { shared }: { shared(specifier: string): boolean },
): PluginDirectory {
  const log = app.logger;
  const directory = loader.attach(dir, shared);
  const settled = (what: string, action: Promise<unknown>): Promise<unknown> =>
    action.catch(err => log.error(`${what}失败:`, err));
  /** 在册的实例里，定义是从这个目录导入的（`name` 给了就只看这个名字的） */
  const held = (name?: string): string[] =>
    app.plugins
      .getStatus()
      .filter(status => name === undefined || status.name === name)
      .map(status => status.instanceId)
      .filter(id => {
        const definition = app.plugins.getPlugin(id)?.definition;
        return definition !== undefined && directory.holds(definition);
      });
  const unload = (instances: string[]): Promise<unknown> => Promise.all(instances.map(id => app.plugins.unload(id)));
  const sync = directorySync(
    directory.dir,
    {
      holds(name) {
        const definition = moduleDefinitionOf(app, name);
        return definition && directory.holds(definition);
      },
      rescan: () => settled(`装载 ${directory.dir} 里新出现的插件`, discovery.rescan()),
      reload(name) {
        log.info(`${directory.dir} 里的插件 "${name}" 变了，重新导入`);
        return settled(`重新导入插件 "${name}" `, discovery.reload(name));
      },
      unload(name) {
        log.info(`${directory.dir} 里已没有插件 "${name}"，卸下`);
        return settled(`卸下插件 "${name}" `, unload(held(name)));
      },
    },
    new Map(),
  );

  const unloadHeld = (): Promise<unknown> => settled(`卸下 ${directory.dir} 里的插件`, unload(held()));

  let last: Promise<unknown> = Promise.resolve();
  let removed = false;
  const queue = (step: () => unknown): Promise<void> => {
    last = last.then(step);
    return last.then(() => {});
  };
  return {
    sync: () => queue(() => (removed || app.stopping ? undefined : sync())),
    remove() {
      removed = true;
      directory.detach();
      const first = unloadHeld();
      return queue(() => Promise.all([first, unloadHeld()]));
    },
  };
}
