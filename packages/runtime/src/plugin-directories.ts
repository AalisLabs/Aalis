import { type Dirent, existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isBuiltin, registerHooks } from 'node:module';
import { basename, dirname, join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  declaresPlugin,
  type Logger,
  moduleDefinitionOf,
  type PluginDefinition,
  type PluginDescriptor,
  type PluginDirectory,
  type PluginLoader,
  type PluginSourceDriver,
  type PluginStatusEntry,
} from '@aalis/core';
import { assertAbsolute } from './data-dir.js';
import { importPluginDefinition, packageEntry, pluginPackage, readManifest } from './node-modules-loader.js';

// ============================================================
// plugin-directories —— 安装集之外的插件目录
//
// 宿主可以把安装集之外的目录接成插件来源（plugin-source 的 addDirectory）：目录下每个真实的子目录是一个插件包，认法与别处
// 相同（包清单带 aalis-plugin 关键词，入口按 import() 的规则解析），发现时排在原加载器交来的之后。接上之后由接它的一方
// 叫宿主对一遍：新出现的装载，构建产物变了的重新导入，不在了的卸下。接哪个目录、什么时候对，宿主不管。
// ============================================================

/** 一个目录下认得出的插件包：名字（或子目录）→ 指纹（{@link fingerprint}） */
type Prints = Map<string, string | undefined>;

/** 接上的一个目录：每接一次是一个，撤掉之后同一个目录再接上是新的一个 */
interface AttachedDirectory {
  /** 目录的真实路径 */
  readonly dir: string;
  /** 这份定义是不是从这一次接上的目录导入出来的 */
  holds(definition: PluginDefinition): boolean;
  /** 这份定义是不是从同一个目录先前接上、已撤掉的某一次导入出来的；这一次自己也撤掉之后都不是：那时同一个目录可以又接上了 */
  supersedes(definition: PluginDefinition): boolean;
  /** 摘掉：之后的发现不再看它、不再从它导入，它的模块解析钩子注销。再调不影响之后接上的同一个目录 */
  detach(): void;
}

interface DirectoryPluginLoader extends PluginLoader {
  /** 接上一个目录（本机绝对路径，须已存在）；它已经接着时抛错。`shared` 见 plugin-source 的 `addDirectory` */
  attach(dir: string, shared: (specifier: string) => boolean): AttachedDirectory;
}

/** 加载器记的接上的一次。导入出来的定义还在它就还在，所以只记这两样，接目录的一方交来的东西不经它留下 */
interface Source {
  /** 目录的真实路径 */
  readonly dir: string;
  /** 目录的地址前缀（以 / 结尾） */
  readonly rootUrl: string;
}

/**
 * 说明符是包名或包名加子路径：相对与绝对路径、`#` 打头的包内别名、带协议的（`node:`、`file:`、`data:`）、Node 内置模块
 * （带不带 `node:` 都算）都不是
 */
const isPackage = (specifier: string): boolean =>
  !isBuiltin(specifier) && !/^[./#]|^[A-Za-z][A-Za-z0-9+.-]*:/.test(specifier);

/** 目录下的一个子目录 */
interface Folder {
  /** 子目录的路径 */
  readonly dir: string;
  /** 包清单；读不出时为 null */
  readonly manifest: Record<string, unknown> | null;
  /** 名字被读目录时排在前面的同名插件包占着时，那一份所在的子目录：这一份不装 */
  readonly shadowedBy?: string;
}

/**
 * `root` 下的真实子目录（符号链接的不算）与各自的包清单，按读目录的次序。带 aalis-plugin 关键词、name 相同的几份里，排在
 * 前面的那一份占住这个名字，不论它入口解不解得出、导入成不成。发现与对一遍都从这里取：装的与对一遍时看的是同一份
 */
function foldersIn(root: string): Folder[] {
  let dirents: Dirent[];
  try {
    dirents = readdirSync(root, { withFileTypes: true });
  } catch {
    // 目录没了：里面的都不在了
    return [];
  }
  const owners = new Map<string, string>();
  return dirents
    .filter(dirent => dirent.isDirectory())
    .map(dirent => {
      const dir = join(root, dirent.name);
      const manifest = readManifest(dir);
      const name = manifest?.name;
      if (!declaresPlugin(manifest) || typeof name !== 'string') return { dir, manifest };
      const shadowedBy = owners.get(name);
      if (shadowedBy === undefined) owners.set(name, dir);
      return { dir, manifest, shadowedBy };
    });
}

/**
 * 在 `primary` 之后接上若干目录下的插件包，目录经 `attach` 接上。
 *
 * - `discover()`：先 `primary` 的，再各目录下的（{@link foldersIn}；同一个目录里同名的只交出排在前面的那一份，后面的告警）。
 *   插件名已被前一份占着的由发现驱动跳过，所以装进安装集的包不会被目录下同名的包顶掉。
 * - 每接一次是一个来源：描述符与导入出来的定义记的是这一次，不是目录的路径。撤掉之后同一个目录再接上是新的一次，先前那一次
 *   发现的包不再导入，已导入的定义算来源已撤掉（`stale`）。在途的导入落定时这一次已被撤掉的，导入失败。
 *   按对一遍时卸下的判据已认不出这个包（文件夹删了、看不了、换成了符号链接、包清单读不出、不再带 aalis-plugin 关键词或不再是这个名字），
 *   或入口文件已不在盘上的，同样算来源已撤掉。别处在途的导入落定之前目录对过一遍的，那时它还没登记，无从卸下。
 *   同名的几份里谁占住名字不在这里看，由对一遍处理。
 * - 目录下的包引接目录时的规则（`shared`）说与宿主共用的包时，解析到宿主那一份：每接一个目录登记一个模块解析钩子，
 *   发起导入的模块在这个目录里时（一个接着的目录套着另一个的，里层目录里的模块只归里层管），依次从安装集目录、`primary`
 *   上一次发现的各插件包目录解析，第一个解析得出的算数（契约包往往只是各插件的依赖，从安装集根上解析不到），都解析不到才从
 *   发起导入的模块照常解析。于是宿主解析得到的包，包自己文件夹里即使另装了一份也用不到，进程里仍只有宿主那一份，导入前不必
 *   再核对；宿主各处都解析不到的，用的是包自己文件夹里的那一份。别的依赖照常取包自己文件夹里的。
 * - 只装真实路径落在这个目录里的模块：符号链接的子目录不收；入口、或这里的模块引的文件经符号链接落到外面的，导入失败
 *   （模块的地址是解开符号链接之后的）。接它的一方管得住往这个目录里写，管不住链接指向的地方：装了它，往那里写就绕过了
 *   这道管束，落到外面的模块引与宿主共用的包也不再经上面那条解析。Node 内置模块与解析到宿主那一份的包不在此限。
 *
 * @param appDir 安装集目录
 */
export function withPluginDirectories(primary: PluginLoader, appDir: string): DirectoryPluginLoader {
  /** 宿主解析自己的包的位置，由发现定下；几遍发现交叠时以后开始的那一遍为准，`from` 是定下它的那一遍的编号 */
  let anchors = { from: 0, urls: [] as string[] };
  let discoveries = 0;
  /** 接着的各次：目录的真实路径 → 那一次 */
  const attached = new Map<string, Source>();
  /** 描述符是从哪一次接上的目录发现的 */
  const found = new WeakMap<PluginDescriptor, Source>();
  /** 定义是从哪一次接上的目录导入的，导入它的描述符（包的文件夹、名字与入口文件） */
  const origin = new WeakMap<PluginDefinition, { source: Source; desc: PluginDescriptor }>();
  const live = (source: Source): boolean => attached.get(source.dir) === source;
  /** 发起导入的模块归不归 `rootUrl` 这个目录管：在它里面，并且不在它里面另一个接着的目录里（套着时归最里面的那个） */
  const governs = (rootUrl: string, parentURL: string): boolean => {
    if (!parentURL.startsWith(rootUrl)) return false;
    for (const other of attached.values()) {
      if (other.rootUrl.length > rootUrl.length && parentURL.startsWith(other.rootUrl)) return false;
    }
    return true;
  };

  // 目录里的包每次都按盘上现在的文件导入，不分 load 与 reload：它在本进程可能导入过（文件变了、撤掉之后又接上）
  const importFrom = async (source: Source, desc: PluginDescriptor, logger: Logger) => {
    const detached = () => new Error(`插件 "${desc.name}" 所在的目录 ${source.dir} 已不是插件来源，不装载`);
    if (!live(source)) throw detached();
    const entry = realpathSync(desc.source);
    if (!pathToFileURL(entry).href.startsWith(source.rootUrl)) {
      throw new Error(`插件 "${desc.name}" 的入口不在 ${source.dir} 里（${entry}），不装载`);
    }
    const definition = await importPluginDefinition(desc, undefined, logger, true);
    if (!live(source)) throw detached();
    // 名字与包名不符的由发现驱动拒载，不记来源：两个包可以交出同一个定义对象，它可能就是别处登记着的那一份
    if (definition?.name === desc.name) origin.set(definition, { source, desc });
    return definition;
  };
  /** 不在接着的目录里的包交给 `primary` 的同名方法 */
  const via =
    (method: 'load' | 'reload'): PluginLoader['load'] =>
    (desc, logger) => {
      const source = found.get(desc);
      return source === undefined ? primary[method]!(desc, logger) : importFrom(source, desc, logger);
    };

  return {
    async discover(logger) {
      const from = ++discoveries;
      const hosted = await primary.discover(logger);
      if (from > anchors.from) {
        const dirs = [appDir, ...hosted.flatMap(d => (typeof d.metadata?.dir === 'string' ? [d.metadata.dir] : []))];
        anchors = { from, urls: dirs.map(dir => pathToFileURL(join(dir, 'package.json')).href) };
      }
      const mine: PluginDescriptor[] = [];
      for (const source of attached.values()) {
        for (const { dir, manifest, shadowedBy } of foldersIn(source.dir)) {
          if (shadowedBy !== undefined) {
            logger.warn(
              `插件 "${manifest?.name}" 在 ${source.dir} 里有两份（${basename(shadowedBy)} 与 ${basename(dir)}），只认读目录时排在前面的那一份`,
            );
            continue;
          }
          const desc = pluginPackage(logger, dir, manifest);
          if (!desc) continue;
          found.set(desc, source);
          mine.push(desc);
        }
      }
      return [...hosted, ...mine];
    },
    load: via('load'),
    // `primary` 重新导入不了的，这一层也不带 reload：宿主据它决定提不提供换代码，拿 `primary` 的 load 顶替的话换上的是缓存里的旧代码
    ...(primary.reload && { reload: via('reload') }),
    stale(definition) {
      const from = origin.get(definition);
      if (from === undefined) return primary.stale?.(definition) ?? false;
      if (!live(from.source)) return true;
      const { name, source: entry, metadata } = from.desc;
      const dir = metadata?.dir as string;
      try {
        if (!lstatSync(dir).isDirectory()) return true;
      } catch {
        // 看不了（文件夹没了，上一层已不是目录或进不去）：同样认不出这个包
        return true;
      }
      const manifest = readManifest(dir);
      return !declaresPlugin(manifest) || manifest?.name !== name || !existsSync(entry);
    },
    attach(given, shared) {
      assertAbsolute('Plugin directory', given);
      const dir = realpathSync(given);
      if (attached.has(dir)) throw new Error(`Plugin directory is already attached: ${dir}`);
      const rootUrl = `${pathToFileURL(dir).href}/`;
      const hooks = registerHooks({
        resolve(specifier, context, nextResolve) {
          const { parentURL } = context;
          if (parentURL === undefined || !governs(rootUrl, parentURL)) return nextResolve(specifier, context);
          if (isPackage(specifier) && shared(specifier)) {
            for (const anchor of anchors.urls) {
              try {
                return nextResolve(specifier, { ...context, parentURL: anchor });
              } catch {
                // 这个位置解析不到，试下一个
              }
            }
          }
          // 交给 nextResolve 的上下文会并进本钩子拿到的这一份（上面试过的位置留在了里面），所以把发起导入的模块显式交回去
          const result = nextResolve(specifier, { ...context, parentURL });
          if (result.url.startsWith('file:') && !result.url.startsWith(rootUrl)) {
            throw new Error(
              `${dir} 里的模块 ${fileURLToPath(parentURL)} 引的 "${specifier}" 不在这个目录里（${fileURLToPath(result.url)}），不装载`,
            );
          }
          return result;
        },
      });
      const source: Source = { dir, rootUrl };
      attached.set(dir, source);
      return {
        dir,
        holds: definition => origin.get(definition)?.source === source,
        supersedes(definition) {
          const from = origin.get(definition)?.source;
          return live(source) && from !== source && from?.dir === dir;
        },
        detach() {
          if (!live(source)) return;
          attached.delete(dir);
          hooks.deregister();
        },
      };
    },
  };
}

/** 对一遍时要问的与要做的 */
interface DirectorySyncActions {
  /** 这个名字登记着的是不是从这个目录导入的那一份；别处来的同名插件占着时为 false，没有登记时为 undefined */
  holds(name: string): boolean | undefined;
  /** 在册的实例里定义是从这个目录导入的，它们的插件名 */
  held(): Iterable<string>;
  rescan(): Promise<unknown>;
  reload(name: string): Promise<unknown>;
  unload(name: string): Promise<unknown>;
}

/**
 * `root`（接着的一个目录）下一个包的指纹：包清单，加上入口所在目录里（不进 node_modules）每个文件的路径、修改时间与大小。
 * 入口在 dist 里的包，构建产物变了指纹才变；入口就在包根的，整个包目录都算。入口解析不出、读到一半目录没了（都是正在构建）
 * 时为 undefined
 */
function fingerprint(root: string, dir: string, manifest: Record<string, unknown>): string | undefined {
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
    const [home, folder] = [realpathSync(dir), realpathSync(dirname(entry))];
    // 入口就在包根：包清单随包根一起走到
    if (folder === home) walk(home);
    else {
      add(join(dir, 'package.json'));
      // 入口所在目录经符号链接落到接着的目录之外的不进去走，只算入口文件：那里可以是任意大的一棵树，这样的包导入时也会被拒
      if (folder.startsWith(`${realpathSync(root)}${sep}`)) walk(folder);
      else add(entry);
    }
    return lines.sort().join('\n');
  } catch {
    return undefined;
  }
}

/**
 * 交回「对一遍」：把 `root`（接着的一个目录）下现在的插件包（{@link foldersIn}，同名的只看占住名字的那一份）与上一遍记下的
 * 比、与此刻的登记对，按差别调 `actions`，等这些动作落定。第一遍当作上一遍什么都没有。
 *
 * - 包的指纹变了（含新出现的）：登记着的是这一份就 `reload`；这个名字没有登记就 `rescan`（一遍里只调一次）；被别处来的
 *   同名插件占着的不动。包清单没写 name 的插件包装不上，变了也 `rescan`：发现拒载它时记下原因。
 * - 在册的实例里有定义从这个目录导入的、而这个名字现在目录里认不出了（文件夹删了、包清单读不出或不再是这个名字）：`unload`。
 *   看的是此刻的登记，不论上一遍见没见过它（如别处的热扫描装上的）。
 * - 文件夹在但指纹算不出（正在构建）：不动，记着的指纹留到算得出时再比。
 */
export function directorySync(root: string, actions: DirectorySyncActions): () => Promise<void> {
  /** 上一遍记下的指纹：插件名 → 占住这个名字的那一份的指纹 */
  let named: Prints = new Map();
  /** 上一遍记下的、包清单没写 name 的插件包的指纹：子目录 → 指纹 */
  let nameless: Prints = new Map();
  return async () => {
    const nowNamed: Prints = new Map();
    const nowNameless: Prints = new Map();
    for (const { dir, manifest, shadowedBy } of foldersIn(root)) {
      if (shadowedBy !== undefined || !manifest || !declaresPlugin(manifest)) continue;
      // 算不出指纹的沿用记着的
      const print = fingerprint(root, dir, manifest);
      if (typeof manifest.name === 'string') nowNamed.set(manifest.name, print ?? named.get(manifest.name));
      else nowNameless.set(dir, print ?? nameless.get(dir));
    }
    const work: Promise<unknown>[] = [];
    for (const name of actions.held()) {
      if (!nowNamed.has(name)) work.push(actions.unload(name));
    }
    let rescan = [...nowNameless].some(([dir, print]) => print !== nameless.get(dir));
    for (const [name, print] of nowNamed) {
      if (print === named.get(name)) continue;
      const holds = actions.holds(name);
      if (holds) work.push(actions.reload(name));
      else if (holds === undefined) rescan = true;
    }
    named = nowNamed;
    nameless = nowNameless;
    if (rescan) work.push(actions.rescan());
    await Promise.all(work);
  };
}

/**
 * plugin-source 的 `addDirectory`：把 `dir` 按规则 `shared` 接到 `loader` 上，交回句柄。
 *
 * - `sync()` 对一遍（{@link directorySync}）：新出现的经驱动的 `rescan` 装载，构建产物变了的经驱动的 `reload` 重新
 *   导入，不在了的把这个名字在册、从这次接上的目录导入的各实例卸下（卸的途中又有这样的实例登记上的接着卸）。第一遍当作
 *   上一遍什么都没有，目录下现有的包都算新出现。各遍依次做，一遍没做完时再调的排在它后面；开始停机之后、`remove()` 之后
 *   调的不对，当场兑现。先前从同一个目录装载的（那一次接上的已撤掉）还没卸完时，等它们卸完再对：它们还占着名字，对这一次是
 *   别处来的，不等的话这一遍不动它们，卸完之后也再没有人装载。
 * - `remove()` 当即摘掉目录，卸下调用之后在册的、定义出自这次接上的目录的各实例，等它们都关完：卸完再看，卸的途中又有
 *   这样的实例登记上的接着卸，兑现时注册表里没有这样的实例。摘掉之后发现驱动导入不了它的包，已经导入、还没登记的也不再
 *   登记（加载器的 `stale`），所以不等在途的那一遍：那一遍可能正等着一个初始化不返回的插件。开始停机之后调的不等也不卸，
 *   当场兑现：那些实例由停机关掉。
 *
 * 一个动作失败只记下：同一遍里别的动作照常等，交回的 Promise 不拒绝
 */
export function attachPluginDirectory(
  driver: PluginSourceDriver,
  loader: Pick<DirectoryPluginLoader, 'attach'>,
  dir: string,
  { shared }: { shared(specifier: string): boolean },
): PluginDirectory {
  const { app } = driver;
  const log = app.logger;
  const directory = loader.attach(dir, shared);
  const settled = (what: string, action: Promise<unknown>): Promise<unknown> =>
    action.catch(err => log.error(`${what}失败:`, err));
  /** 这个 id 上此刻在册的实例，定义是不是 `mine` 认的那些；缺省是从这次接上的目录导入的 */
  const ours = (instanceId: string, mine = directory.holds): boolean => {
    const definition = app.plugins.getPlugin(instanceId)?.definition;
    return definition !== undefined && mine(definition);
  };
  /** 在册的实例里，定义是 `mine` 认的那些 */
  const instances = (mine?: typeof directory.holds): PluginStatusEntry[] =>
    app.plugins.getStatus().filter(status => ours(status.instanceId, mine));
  /**
   * 卸到一个不剩：卸下 `instances(mine)` 交回的各实例，卸完再看，卸的途中、或调用所在的那一段同步代码里（发现驱动过了来源检查、
   * 还没登记）又登记上的接着卸。每一圈先看停机开始了没有：开始之后的卸载一律被拒，那些实例由停机关掉。
   * 逐个发起时再认一遍：前一个实例还在初始化时被卸，它的取消监听就在发起卸载的调用栈里跑，里面可能把后面某个 id 上的
   * 实例卸掉、换成别处登记的，那一个不是这个目录的，不卸
   */
  const unloadAll = async (what: string, mine?: typeof directory.holds): Promise<void> => {
    do {
      if (app.stopping) return;
      const unloads = instances(mine).map(({ instanceId }) => ours(instanceId, mine) && app.plugins.unload(instanceId));
      await settled(what, Promise.all(unloads));
    } while (instances(mine).length > 0);
  };
  const sync = directorySync(directory.dir, {
    holds(name) {
      const definition = moduleDefinitionOf(app, name);
      return definition && directory.holds(definition);
    },
    held: () => new Set(instances().map(status => status.name)),
    rescan: () => settled(`装载 ${directory.dir} 里新出现的插件`, driver.rescan()),
    reload(name) {
      log.info(`${directory.dir} 里的插件 "${name}" 变了，重新导入`);
      return settled(`重新导入插件 "${name}" `, driver.reload(name));
    },
    unload(name) {
      log.info(`${directory.dir} 里已没有插件 "${name}"，卸下`);
      return unloadAll(`卸下插件 "${name}" `, definition => directory.holds(definition) && definition.name === name);
    },
  });

  let last: Promise<unknown> = Promise.resolve();
  let removed = false;
  return {
    sync() {
      if (removed || app.stopping) return Promise.resolve();
      last = last
        .then(() => unloadAll(`卸下先前从 ${directory.dir} 装载的插件`, directory.supersedes))
        .then(() => (removed || app.stopping ? undefined : sync()));
      return last.then(() => {});
    },
    async remove() {
      removed = true;
      directory.detach();
      await unloadAll(`卸下 ${directory.dir} 里的插件`);
    },
  };
}
